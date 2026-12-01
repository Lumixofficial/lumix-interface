import type { Metadata } from "next";
import { NetworkOptionsWorkspace } from "@/components/live-options-workspace";
import "./options.css";

export const metadata: Metadata = {
  title: "Options | Lumix",
  description: "Explore standardized crypto options across expiration dates and strikes.",
};

export default function OptionsPage() {
  return (
    <main className="options-page trade-container">
      <NetworkOptionsWorkspace />
    </main>
  );
}
