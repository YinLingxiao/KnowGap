import type { UploadQueue } from "@/lib/materials/uploads";

export const OUTLINE_CONFIRMED_EVENT = "knowgap:outline-confirmed";

/** Failed jobs have finished parsing. A queued retry becomes pending again. */
export function whenOutlineReady(queue: UploadQueue, subjectId: string, run: () => void): () => void {
  const check = () => {
    if (queue.snapshot().some((job) => job.subjectId === subjectId && job.state !== "failed")) return;
    unsubscribe();
    run();
  };
  const unsubscribe = queue.subscribe(check);
  check();
  return unsubscribe;
}
