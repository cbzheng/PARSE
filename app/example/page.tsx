import type { Metadata } from "next";
import { ExampleRunPage } from "@/src/storyline-renderer/StorylinePage";

export const metadata: Metadata = {
  title: "Example run · PARSE",
};

export default function ExampleRoute() {
  return <ExampleRunPage />;
}
