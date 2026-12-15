"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { Icon } from "./icon";

export type OptionsFeedback = {
  tone: "success" | "warning" | "error";
  title: string;
  text: string;
  transactionUrl?: string;
};

const feedbackIcon = { success: "check", warning: "alert-triangle", error: "alert-circle" } as const;

export function OptionsInlineFeedback({ feedback, children }: { feedback: OptionsFeedback; children?: ReactNode }) {
  const { tone, title, text, transactionUrl } = feedback;
  const feedbackRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = feedbackRef.current;
    if (element?.closest(".option-drawer-scroll")) element.scrollIntoView({ block: "nearest" });
  }, [tone, title, text]);
  return (
    <div ref={feedbackRef} className="trade-inline-status option-inline-feedback" data-tone={tone}
      role={tone === "error" ? "alert" : "status"}>
      <Icon name={feedbackIcon[tone]} size={16} />
      <div>
        <strong>{title}</strong>
        <p>{text}</p>
        {transactionUrl && <a href={transactionUrl} target="_blank" rel="noreferrer">View transaction</a>}
        {children}
      </div>
    </div>
  );
}
