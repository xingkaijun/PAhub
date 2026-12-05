import React from "react";
import { CountUp, riseIndex } from "./motion";

type CardTone = "accent" | "success" | "warn" | "orange" | "danger";

export function WorkbenchCardGrid({ children, label, layout, className }: {
  children: React.ReactNode;
  label?: string;
  layout?: "stacked" | "wide-second";
  className?: string;
}) {
  return <section className={`summaryGrid nbSum${layout ? ` summaryGrid--${layout}` : ""}${className ? ` ${className}` : ""}`} aria-label={label}>{children}</section>;
}

export function WorkbenchCard({ title, value, tone, index = 0, children, label, className, onClick, active, hint }: {
  title: React.ReactNode;
  value?: string | number;
  tone?: CardTone;
  index?: number;
  children?: React.ReactNode;
  label?: string;
  className?: string;
  onClick?: () => void;
  active?: boolean;
  hint?: string;
}) {
  const toneClass = tone === "accent" ? " nbInk" : tone ? ` summaryCard--${tone}` : "";
  const interactiveClass = onClick ? ` isClickable${active ? " isActive" : ""}` : "";
  const Tag = label ? "section" : "article";
  return (
    <Tag
      className={`summaryCard nbRise${toneClass}${interactiveClass}${className ? ` ${className}` : ""}`}
      style={riseIndex(index)}
      aria-label={label}
      title={hint}
      role={onClick ? "button" : undefined}
      tabIndex={onClick ? 0 : undefined}
      aria-pressed={onClick ? Boolean(active) : undefined}
      onClick={onClick}
      onKeyDown={onClick ? (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onClick();
        }
      } : undefined}
    >
      <div className="summaryCardTitle">{title}</div>
      {value !== undefined && <strong className="summaryCardFigure"><CountUp value={value} /></strong>}
      {children}
    </Tag>
  );
}
