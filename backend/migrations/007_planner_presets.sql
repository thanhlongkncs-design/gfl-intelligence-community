CREATE TABLE gfl_planner_presets (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES gfl_users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
  is_default boolean NOT NULL DEFAULT false,
  cargo jsonb NOT NULL CHECK(jsonb_typeof(cargo)='object'),
  departure jsonb NOT NULL CHECK(jsonb_typeof(departure)='object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX gfl_planner_presets_name ON gfl_planner_presets(user_id, lower(name));
CREATE UNIQUE INDEX gfl_planner_presets_default ON gfl_planner_presets(user_id) WHERE is_default;
