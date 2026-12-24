import { cloneElement, useId, type ReactElement, type ReactNode } from "react";
import { Help } from "./Tooltip";

type ControlProps = { id?: string };

type FieldLabelProps = {
  label: ReactNode;
  help: string;
  className?: string;
  labelClassName?: string;
  htmlFor?: string;
  after?: ReactNode;
  children?: ReactElement<ControlProps>;
};

/**
 * Typography utilities in className describe the label. Keep them off the
 * outer wrapper so the control does not inherit the label weight, size,
 * spacing, or color. Layout utilities (margins, flex, grid spans) stay on the
 * wrapper.
 */
const LABEL_TYPE_CLASS =
  /^(?:text-|font-|tracking-|leading-|uppercase$|lowercase$|capitalize$|normal-case$|italic$|not-italic$)/;

function splitLabelClasses(className?: string): { layout: string; label: string } {
  const layout: string[] = [];
  const label: string[] = [];
  for (const token of (className ?? "").split(/\s+/).filter(Boolean)) {
    if (LABEL_TYPE_CLASS.test(token)) label.push(token);
    else layout.push(token);
  }
  return { layout: layout.join(" "), label: label.join(" ") };
}

/**
 * A field label, its control, and the Help marker beside the label. The
 * marker stays outside the label so it is not part of the control name.
 */
export function FieldLabel({
  label,
  help,
  className,
  labelClassName,
  htmlFor,
  after,
  children,
}: FieldLabelProps) {
  const generated = useId();
  const existing = children?.props.id;
  const id = htmlFor ?? existing ?? generated;
  const control = children && existing !== id ? cloneElement(children, { id }) : children;
  const parts = splitLabelClasses(className);
  const labelClasses = [parts.label, labelClassName].filter(Boolean).join(" ");
  return (
    <div className={parts.layout || undefined}>
      <span
        className={`inline-flex min-w-0 max-w-full items-baseline gap-1 align-baseline ${labelClasses}`}
      >
        <label htmlFor={id}>{label}</label>
        <Help text={help} />
      </span>
      {control}
      {after}
    </div>
  );
}

/**
 * An inline checkbox label and its Help marker. The marker sits outside the
 * label so the checkbox name stays the label text alone.
 */
export function CheckboxLabel({
  label,
  help,
  className,
  children,
}: {
  label: ReactNode;
  help: string;
  className?: string;
  children: ReactElement<ControlProps>;
}) {
  const generated = useId();
  const existing = children.props.id;
  const id = existing ?? generated;
  const control = existing ? children : cloneElement(children, { id });
  const parts = splitLabelClasses(className);
  const align = parts.layout.split(/\s+/).includes("items-start") ? "items-start" : "items-center";
  return (
    <div className={parts.layout || undefined}>
      <span className={`inline-flex ${align} gap-1`}>
        <label htmlFor={id} className={`inline-flex ${align} gap-2`}>
          {control}
          <span className={parts.label || undefined}>{label}</span>
        </label>
        <span className={`inline-flex shrink-0 ${align}`}>
          <Help text={help} />
        </span>
      </span>
    </div>
  );
}
