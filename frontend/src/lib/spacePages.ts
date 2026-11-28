import { API_BASE_URL } from "@/lib/config";

export function spacePagesKey(subjectId: string) {
  return `knowgap.space.pages.v1:${API_BASE_URL}:${subjectId}`;
}
