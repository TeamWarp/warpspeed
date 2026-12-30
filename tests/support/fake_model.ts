import {
  type AssistantMessage,
  fauxAssistantMessage,
  type FauxResponseStep,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type SimpleStreamOptions,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import * as Array from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ReviewModel } from "../../src/container/session.ts";
import type { SubmittedReviewReport } from "../../src/workflow/report.ts";

export const makeFakeModel = (responses: ReadonlyArray<FauxResponseStep>) => {
  const requests: Array<ModelRequest> = [];
  const { provider, getModel, setResponses } = fauxProvider({
    models: [{ id: "fake-model", reasoning: true }],
  });
  setResponses(
    Array.map(responses, (response): FauxResponseStep => (context, options, state, model) => {
      requests.push(toModelRequest(context, options));

      return typeof response === "function"
        ? response(context, options, state, model)
        : response;
    }),
  );

  const layer = Layer.succeed(ReviewModel, {
    registerWith: (modelRuntime) =>
      Effect.sync(() => {
        modelRuntime.registerNativeProvider(provider);
        return getModel();
      }),
  });

  return { layer, requests };
};

export const stallUntilStopped = (lateAnswer: AssistantMessage) => {
  const { promise: asked, resolve } = Promise.withResolvers<AbortSignal>();
  const answer: FauxResponseStep = (_context, options) => {
    const signal = options!.signal!;
    resolve(signal);
    return new Promise((answerWith) => {
      signal.addEventListener("abort", () => answerWith(lateAnswer), { once: true });
    });
  };

  return { answer, asked };
};

export const finding: SubmittedReviewReport["findings"][number] = {
  severity: "should-fix",
  title: "Empty lists crash the app",
  path: "app.ts",
  revision: "head",
  line: 1,
  code: "new",
  trigger: "An empty list",
  effect: "Crashes",
  support: "The caller doesn't check",
  base: "Returned nothing",
  head: null,
  introduced: true,
};
export const report: SubmittedReviewReport = {
  verdict: "human_review_required",
  findings: [finding],
  checked: ["app.ts:1"],
  uncertainty: [],
};

export const callTools = (...calls: ReadonlyArray<ToolCall>) =>
  fauxAssistantMessage(Array.fromIterable(calls), { stopReason: "toolUse" });
export const submit = (input: object = report) => fauxToolCall("submitReview", { ...input });

/* Helpers */

const toModelRequest = (
  { messages }: TranscriptContext,
  options: SimpleStreamOptions | undefined,
) => ({
  systemPrompt: getCurrentSystemPrompt(messages),
  toolNames: Array.map(getCurrentTools(messages), ({ name }) => name),
  conversation: Array.filter(messages, ({ role }) => role !== "system"),
  reasoning: options?.reasoning,
});

/* Types */

type ModelRequest = ReturnType<typeof toModelRequest>;
