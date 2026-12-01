import { CodedError, type ApiErrorCode } from '@kuroko/contracts/errors';
import type { SavedChat } from '@kuroko/contracts/chat';

export type ChatInputTransformer = (input: { userId: number; chat: SavedChat; text: string; signal: AbortSignal }) => Promise<string>;
export const preparedChatInputLimit = 48_000;
export type RegisteredChatInput = { run: ChatInputTransformer; revision?: (userId: number) => number };
export type ChatInputTransformers = ReadonlyMap<string, RegisteredChatInput>;

export class ChatInputError extends CodedError<ApiErrorCode> {
  constructor(code: ApiErrorCode, readonly status = 422) { super(code); }
}
