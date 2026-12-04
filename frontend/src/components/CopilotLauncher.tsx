import { Button } from "./ui";
import { AiTile } from "./AiMark";

/** Shared toolbar entry for the existing contextual panel. */
export function CopilotLauncher({ isOpen, onClick }: {
  isOpen: boolean;
  onClick: () => void;
}) {
  if (isOpen) return null;
  return (
    <Button
      type="button"
      onClick={onClick}
      aria-label="Mở Trợ lý GFL"
      aria-expanded={false}
      title="GFL AI · Trợ lý GFL"
      variant="ghost"
      className="size-10 shrink-0 !p-0"
    >
      <AiTile size={24} className="!rounded-lg" />
    </Button>
  );
}
