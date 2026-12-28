import {
  type Api,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type Model,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import * as Array from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { FileSystem } from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as String from "effect/String";
import { type AuthorClaims, buildReviewPrompt, REVIEW_SYSTEM_PROMPT } from "./prompt.ts";
import type { ReviewRepository } from "./repository.ts";
import { makeReviewTools } from "./tools/index.ts";
import type { Submission } from "./tools/submit.ts";
import { measureUsage, ReviewUsage } from "./usage.ts";

/* Public */

export const runReviewSession = Effect.fn("runReviewSession")(function* (
  repository: ReviewRepository,
  claims: AuthorClaims,
) {
  const { tools, submission } = yield* makeReviewTools(repository);
  const session = yield* openReviewSession({ systemPrompt: REVIEW_SYSTEM_PROMPT, tools });
  const startedAt = yield* Clock.currentTimeMillis;

  const result = yield* buildReviewPrompt(repository, claims).pipe(
    Effect.flatMap((prompt) => promptUntilSettled(session, prompt)),
    Effect.andThen(requireSubmittedReport(session, submission)),
    Effect.timeoutOrElse({
      duration: TIME_LIMIT,
      orElse: () => Effect.fail(new NoReport({ reason: `out of time after ${TIME_LIMIT}` })),
    }),
    Effect.result,
  );

  // A timeout doesn't wait for Pi to stop, and its last answer still counts toward the cost.
  yield* stopSession(session);
  const usage = measureUsage(session, repository, (yield* Clock.currentTimeMillis) - startedAt);

  return yield* Effect.fromResult(result).pipe(
    Effect.map((report) => ({ report, usage })),
    Effect.catchTag("NoReport", ({ reason }) => new UnfinishedReview({ reason, usage })),
  );
}, Effect.scoped);

export const openReviewSession = Effect.fn("openReviewSession")(function* ({
  systemPrompt,
  tools,
}: {
  readonly systemPrompt: string;
  readonly tools: ReadonlyArray<ToolDefinition>;
}) {
  const workspace = yield* (yield* FileSystem).makeTempDirectoryScoped({ prefix: "workspace-" });
  const modelRuntime = yield* makeIsolatedModelRuntime;
  const model = yield* (yield* ReviewModel).registerWith(modelRuntime);

  const { session } = yield* Effect.acquireRelease(
    Effect.promise(() =>
      createAgentSession({
        cwd: workspace,
        agentDir: workspace,
        modelRuntime,
        model,
        thinkingLevel: "high",
        tools: Array.map(tools, ({ name }) => name),
        customTools: Array.fromIterable(tools),
        resourceLoader: makeSystemPromptLoader(systemPrompt),
        sessionManager: SessionManager.inMemory(workspace),
        settingsManager: SettingsManager.inMemory(REVIEW_SETTINGS),
      }),
    ),
    ({ session }) =>
      Effect.andThen(
        stopSession(session),
        Effect.sync(() => session.dispose()),
      ),
  );

  return session;
});

export class ReviewModel extends Context.Service<
  ReviewModel,
  {
    registerWith(modelRuntime: ModelRuntime): Effect.Effect<Model<Api>>;
  }
>()("warpspeed/container/ReviewModel") {
  static readonly layer = Layer.succeed(ReviewModel, {
    registerWith: Effect.fnUntraced(function* (modelRuntime: ModelRuntime) {
      modelRuntime.registerProvider("anthropic", { baseUrl: MODEL_URL });
      yield* Effect.promise(() =>
        modelRuntime.setRuntimeApiKey("anthropic", MODEL_KEY_PLACEHOLDER),
      );

      return yield* Effect.fromNullishOr(modelRuntime.getModel("anthropic", "claude-opus-5-6"));
    }, Effect.orDie),
  });
}

/* Helpers */

const TIME_LIMIT = "15 minutes";

const promptUntilSettled = (session: AgentSession, prompt: string) =>
  Effect.tryPromise({
    try: () => session.prompt(prompt),
    catch: () => new NoReport({ reason: "Pi failed" }),
  });

/** Pi waits for its model call and tools to stop. The limit is for one that never does. */
const stopSession = (session: AgentSession) =>
  Effect.timeoutOption(
    Effect.promise(() => session.abort()),
    "10 seconds",
  );

const requireSubmittedReport = Effect.fnUntraced(function* (
  { messages }: AgentSession,
  submission: Ref.Ref<Option.Option<Submission>>,
) {
  const lastMessage = messages.at(-1);
  const submitted = Option.filter(
    yield* Ref.get(submission),
    ({ toolCallId }) =>
      lastMessage?.role === "toolResult" &&
      lastMessage.toolCallId === toolCallId &&
      !lastMessage.isError,
  );

  return yield* Effect.fromOption(
    Option.map(submitted, ({ report }) => report),
    () => new NoReport({ reason: describeEnding(messages) }),
  );
});

const describeEnding = (messages: AgentSession["messages"]) => {
  const answer = Option.getOrUndefined(
    Array.findLast(messages, (message) => message.role === "assistant"),
  );

  switch (answer?.stopReason) {
    case "error":
      return `the model failed (${describeModelError(answer.errorMessage)})`;
    case "aborted":
      return "the model was stopped";
    case "length":
      return "the model's answer was cut off";
    default:
      return "Pi stopped without submitting a report";
  }
};

const KNOWN_MODEL_ERROR = /^\d{3}(?= )|^connection error|stream ended before/i;

/** An error can quote the provider or the model, which can quote code, so only known parts are kept. */
const describeModelError = (error = "") =>
  Option.getOrElse(
    Option.map(String.match(KNOWN_MODEL_ERROR)(error), ([known]) => known),
    () => "unknown error",
  );

/**
 * The container running Pi has no internet access and no secrets. `model.internal` isn't a real host:
 * Cloudflare passes the container's requests for it to our Worker, which replaces the placeholder with
 * the real key and forwards them to Anthropic. Pi won't send a request without a key, so it needs one.
 */
const MODEL_URL = "http://model.internal";
const MODEL_KEY_PLACEHOLDER = "replaced-by-the-worker";

/**
 * `provider.maxRetries` resends a request that failed before the model started answering. `enabled`
 * also resends one whose answer broke off partway. An overloaded model triggers both, so they multiply.
 */
const REVIEW_SETTINGS = {
  compaction: { enabled: false },
  retry: { enabled: true, provider: { maxRetries: 2 } },
  cacheWarming: "off",
} satisfies Parameters<typeof SettingsManager.inMemory>[0];

const makeIsolatedModelRuntime = Effect.acquireRelease(
  Effect.promise(() =>
    ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    }),
  ),
  (modelRuntime) => Effect.promise(() => modelRuntime.dispose()),
);

const makeSystemPromptLoader = (systemPrompt: string): ResourceLoader => {
  const extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() };

  return {
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getExtensions: () => extensions,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    extendResources: () => {},
    reload: async () => {},
  };
};

/* Errors */

class NoReport extends Data.TaggedError("NoReport")<{ readonly reason: string }> {}

/** The model has been paid for, so asking again would cost as much as another review. */
export class UnfinishedReview extends Schema.TaggedError<UnfinishedReview>()("UnfinishedReview", {
  reason: Schema.String,
  usage: ReviewUsage,
}) {
  override get message() {
    return `The review didn't finish: ${this.reason}`;
  }
}
