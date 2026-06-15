import { ChatBedrockConverse } from '@langchain/aws';

/**
 * Single place that constructs the chat model for everything that calls an LLM
 * (customer / stock / support agents, refund image-analysis, the control-number
 * topic classifier, owner-resume parsing, brand-doc extraction).
 *
 * We run on **AWS Bedrock** (Claude Haiku 4.5 by default) via the Converse API,
 * authenticated with a Bedrock API key (bearer token): set
 * `AWS_BEARER_TOKEN_BEDROCK` + `AWS_REGION` in the env and the AWS SDK's default
 * credential chain picks it up automatically, so we pass no explicit
 * `credentials`.
 *
 * Why Bedrock/Claude over Gemini: Gemini 2.5 Flash free tier caps at 20 req/day,
 * and its thinking-on-by-default returned empty replies on tool turns. Claude on
 * Bedrock has no thinking-by-default and more reliable tool calling.
 *
 * Model + region come from `BEDROCK_MODEL_ID` / `AWS_REGION`. A single Haiku
 * model serves both the "fast" (classification) and "full" (reasoning) roles —
 * Haiku is already cheap + fast. Override per-call with `model` if needed.
 */
export interface ChatModelOptions {
  temperature?: number;
  maxTokens?: number;
  /** Override the model id / inference profile for this instance. */
  model?: string;
}

const DEFAULT_MODEL = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const DEFAULT_REGION = 'us-east-1';

export function createChatModel(opts: ChatModelOptions = {}): ChatBedrockConverse {
  const model = opts.model ?? process.env.BEDROCK_MODEL_ID ?? DEFAULT_MODEL;
  const region = process.env.AWS_REGION ?? DEFAULT_REGION;

  return new ChatBedrockConverse({
    model,
    region,
    temperature: opts.temperature ?? 0.3,
    maxTokens: opts.maxTokens ?? 2048,
  });
}

/**
 * Returns the resolved model ID (same logic as createChatModel). Useful for
 * callers that need to record which model was used without creating an instance.
 */
export function resolveModelId(opts?: { model?: string }): string {
  return opts?.model ?? process.env.BEDROCK_MODEL_ID ?? DEFAULT_MODEL;
}
