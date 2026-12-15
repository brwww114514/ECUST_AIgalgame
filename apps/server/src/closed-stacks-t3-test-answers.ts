/** 测试替身：只用于让真实 t3 路由拿到形状合法的四题答案，不替代语义断言。 */
export function isT3CandidateQuestions(questions: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(questions, "support");
}

const hit = { choice: "hit", probabilities: { hit: 0.99, miss: 0.01 } };
const miss = { choice: "miss", probabilities: { hit: 0.01, miss: 0.99 } };
const none = { choice: "none", probabilities: { none: 0.9, reverse: 0.05, deny: 0.05 } };
const supportHit = { choice: "hit", probabilities: { hit: 0.99, miss: 0.01 } };
const supportMiss = { choice: "miss", probabilities: { hit: 0.01, miss: 0.99 } };

export function t3CompleteAnswers(): Record<string, unknown> {
  return { A: hit, B: hit, X: none, support: supportHit };
}

export function t3UnchangedAnswers(): Record<string, unknown> {
  return { A: miss, B: miss, X: none, support: supportMiss };
}

export function t3ConflictAnswers(): Record<string, unknown> {
  return { A: hit, B: hit, X: { choice: "deny", probabilities: { none: 0.05, reverse: 0.05, deny: 0.9 } }, support: supportHit };
}
