import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Pool } from "pg";
import { transaction } from "./db.ts";
import { parsePlannerPreset } from "../shared/plannerPresets.ts";

export function plannerPresetsRouter(pool: Pool) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  const projection = 'id,name,is_default AS "isDefault",cargo,departure';
  router.get("/", (_req, res, next) => {
    pool
      .query(
        `SELECT ${projection} FROM gfl_planner_presets WHERE user_id=$1 ORDER BY created_at,id`,
        [res.locals.staff.id],
      )
      .then((r) => res.json(r.rows))
      .catch(next);
  });
  for (const method of ["post", "put", "delete"] as const)
    router[method](method === "post" ? "/" : "/:id", async (req, res, next) => {
      const id =
        method === "post" ? randomUUID() : (req.params as { id?: string }).id;
      if (!z.uuid().safeParse(id).success) {
        res.status(404).json({ error: "Không tìm thấy mẫu." });
        return;
      }
      let parsed:
        | { success: true; data: ReturnType<typeof parsePlannerPreset> }
        | { success: false }
        | null = null;
      try {
        if (method !== "delete")
          parsed = { success: true, data: parsePlannerPreset(req.body) };
      } catch {
        parsed = { success: false };
      }
      if (parsed && !parsed.success) {
        res.status(400).json({
          error:
            "Mẫu tìm kiếm không hợp lệ. Kiểm tra tên, hàng hóa, DG và ngày khởi hành.",
        });
        return;
      }
      try {
        const result = await transaction(pool, async (db) => {
          const owner = res.locals.staff.id;
          // Serialize all mutations for an account, including first create and default deletion.
          await db.query("SELECT id FROM gfl_users WHERE id=$1 FOR UPDATE", [
            owner,
          ]);
          const rows = (
            await db.query(
              "SELECT id,is_default FROM gfl_planner_presets WHERE user_id=$1 ORDER BY created_at,id",
              [owner],
            )
          ).rows;
          if (method !== "post" && !rows.some((r) => r.id === id)) return null;
          if (method === "delete")
            await db.query(
              "DELETE FROM gfl_planner_presets WHERE id=$1 AND user_id=$2",
              [id, owner],
            );
          else if (parsed?.success) {
            const v = parsed.data;
            const isDefault = Boolean(
              v.isDefault ||
              rows.length === 0 ||
              rows.find((r) => r.id === id)?.is_default,
            );
            if (isDefault)
              await db.query(
                "UPDATE gfl_planner_presets SET is_default=false WHERE user_id=$1",
                [owner],
              );
            if (method === "post")
              await db.query(
                "INSERT INTO gfl_planner_presets(id,user_id,name,is_default,cargo,departure) VALUES($1,$2,$3,$4,$5,$6)",
                [id, owner, v.name, isDefault, v.cargo, v.departure],
              );
            else
              await db.query(
                "UPDATE gfl_planner_presets SET name=$3,is_default=$4,cargo=$5,departure=$6 WHERE id=$1 AND user_id=$2",
                [id, owner, v.name, isDefault, v.cargo, v.departure],
              );
          }
          await db.query(
            `UPDATE gfl_planner_presets SET is_default=true WHERE id=(SELECT id FROM gfl_planner_presets WHERE user_id=$1 ORDER BY created_at,id LIMIT 1) AND NOT EXISTS(SELECT 1 FROM gfl_planner_presets WHERE user_id=$1 AND is_default)`,
            [owner],
          );
          return (
            await db.query(
              `SELECT ${projection} FROM gfl_planner_presets WHERE user_id=$1 ORDER BY created_at,id`,
              [owner],
            )
          ).rows;
        });
        if (!result) res.status(404).json({ error: "Không tìm thấy mẫu." });
        else res.status(method === "post" ? 201 : 200).json(result);
      } catch (error) {
        if ((error as { code?: string }).code === "23505")
          res.status(409).json({ error: "Tên mẫu đã tồn tại." });
        else next(error);
      }
    });
  return router;
}
