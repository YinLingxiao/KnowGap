import type { Metadata } from "next";
import { QuickAsk } from "@/components/quick/QuickAsk";

export const metadata: Metadata = { title: "快问 · Aporia" };

export default function QuickPage() {
  return <QuickAsk />;
}
