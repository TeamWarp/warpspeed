import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export const effect =
  <Args extends Array<unknown>>(
    body: (...args: Args) => Effect.fn.Return<void, unknown, Scope.Scope>,
  ) =>
  (...args: Args) =>
    Effect.runPromise(Effect.scoped(Effect.fnUntraced(body)(...args)));
