/** How the agent process ends: the exit code follows the query's `result` message, and a missing one is a failure. */
export interface Outcome {
  /** Records the query's `result` message. */
  result(isError: boolean): void;
  /** Whether a `result` message was seen. */
  readonly finished: boolean;
  /** 0 only when a `result` message was seen and it was not an error. */
  exitCode(): 0 | 1;
}

export function createOutcome(): Outcome {
  let finished = false;
  let failed = false;
  return {
    result(isError) {
      finished = true;
      failed = isError;
    },
    get finished() {
      return finished;
    },
    exitCode: () => (finished && !failed ? 0 : 1),
  };
}
