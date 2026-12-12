import {
  buildApprovedKnowledge,
  type KnowledgeChunk,
} from "../../src/ai/Knowledge";

// Retrieval/prompt tests share the same reviewed checkout documents. Rebuild
// once per process, never persist across runs, and return independent chunks.
// Tests of the loader itself must call buildApprovedKnowledge directly.
let snapshot: KnowledgeChunk[] | undefined;

export function reviewedKnowledge(): KnowledgeChunk[] {
  snapshot ??= buildApprovedKnowledge(process.cwd());
  return snapshot.map((chunk) => ({ ...chunk }));
}
