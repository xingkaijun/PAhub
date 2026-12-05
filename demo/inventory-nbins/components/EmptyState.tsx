import React from "react";
import { SearchX } from "lucide-react";

interface EmptyStateAction {
  label: string;
  onClick: () => void;
  variant?: "primary" | "default";
}

interface EmptyStateProps {
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
  secondaryActions?: EmptyStateAction[];
  icon?: React.ReactNode;
}

export function EmptyState({
  title,
  description,
  actionLabel,
  onAction,
  secondaryActions,
  icon
}: EmptyStateProps) {
  const hasPrimaryAction = Boolean(actionLabel && onAction);
  const extraActions = secondaryActions ?? [];
  const hasActions = hasPrimaryAction || extraActions.length > 0;

  return (
    <div className="emptyStatePanel" role="status">
      <span className="emptyStateIcon" aria-hidden="true">{icon ?? <SearchX size={22} />}</span>
      <p className="emptyStateTitle">{title}</p>
      {description ? <p className="emptyStateText">{description}</p> : null}
      {hasActions ? (
        <div className="emptyStateActions">
          {hasPrimaryAction ? (
            <button type="button" className="nbButton nbButton--primary" onClick={onAction}>
              {actionLabel}
            </button>
          ) : null}
          {extraActions.map((action, index) => (
            <button
              key={`${action.label}-${index}`}
              type="button"
              className={action.variant === "primary" ? "nbButton nbButton--primary" : "nbButton"}
              onClick={action.onClick}
            >
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
