import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import * as Array from "effect/Array";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import type { ReviewRepository } from "../repository.ts";
import { makeGitTools } from "./git.ts";
import { makeSubmitTool, type Transcript } from "./submit.ts";

/* Public */

export const makeReviewTools = Effect.fnUntraced(function* (repository: ReviewRepository) {
  const services = yield* Effect.context<ChildProcessSpawner>();
  const { submitReview, submission } = yield* makeSubmitTool(repository);

  const gitTools = Array.map(
    Object.entries(makeGitTools(repository)),
    ([name, { description, parameters, run }]) =>
      makePiTool(services, {
        name,
        description,
        parameters,
        answer: ({ input }) =>
          Effect.map(run(input), ({ text, nextOffset }) => ({
            text,
            details: { input, nextOffset },
          })),
      }),
  );
  const submitTool = makePiTool(services, {
    name: "submitReview",
    description: submitReview.description,
    parameters: submitReview.parameters,
    answer: ({ toolCallId, transcript }) => submitReview.run(toolCallId, transcript),
  });

  return { tools: [...gitTools, submitTool], submission };
});

/* Helpers */

const makePiTool = <R>(
  services: Context.Context<R>,
  {
    name,
    description,
    parameters,
    answer,
  }: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Schema.Constraint;
    readonly answer: (call: ToolCall) => Effect.Effect<ToolAnswer, { readonly message: string }, R>;
  },
): ToolDefinition => ({
  name,
  label: name,
  description,
  parameters: Schema.toJsonSchemaDocument(parameters, { onExcessProperty: "error" }).schema,
  execute: (toolCallId, input, signal, _onUpdate, { sessionManager }) =>
    answer({ toolCallId, input, transcript: sessionManager }).pipe(
      Effect.catch(({ message }) => Effect.succeed({ text: message, isError: true })),
      Effect.map(({ text, details, ...outcome }: ToolAnswer) => ({
        content: [{ type: "text" as const, text }],
        details,
        ...outcome,
      })),
      (answered) => Effect.runPromiseWith(services)(answered, { signal }),
    ),
});

/* Types */

interface ToolCall {
  readonly toolCallId: string;
  readonly input: unknown;
  readonly transcript: Transcript;
}

interface ToolAnswer {
  readonly text: string;
  readonly details?: unknown;
  readonly isError?: boolean;
  readonly terminate?: boolean;
}
