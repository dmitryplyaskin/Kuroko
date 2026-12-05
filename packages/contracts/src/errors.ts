export const llmErrorCodes = [
  'invalid_request', 'missing_preset', 'missing_key', 'provider_rejected', 'provider_rate_limit',
  'provider_unavailable', 'provider_protocol', 'custom_api_address_blocked', 'payload_too_large', 'timeout', 'internal_error',
  'custom_api_key_origin_required', 'custom_api_key_origin_mismatch',
] as const;

export const apiErrorCodes = [
  ...llmErrorCodes,
  'plugin_install_disabled', 'plugin_package_invalid', 'plugin_already_installed', 'plugin_conflict', 'plugin_unavailable', 'plugin_settings_conflict',
  'plugin_locale_taken',
  'plugin_github_url_invalid', 'plugin_github_unavailable', 'plugin_github_asset_missing', 'plugin_github_origin_mismatch',
  'plugin_github_package_changed', 'plugin_github_version_not_newer',
  'app_updates_unavailable',
  'translation_settings_invalid', 'translation_settings_conflict', 'translation_not_configured', 'translation_failed',
  'request_rejected', 'request_failed', 'invalid_json', 'unsupported_request_format',
  'api_route_not_found', 'route_not_found', 'server_error',
  'auth_required', 'auth_rate_limit', 'username_invalid', 'password_length', 'username_taken',
  'invalid_credentials', 'current_password_invalid', 'password_unchanged', 'account_name_mismatch',
  'chat_settings_invalid', 'chat_not_found', 'chat_conflict', 'chat_title_invalid', 'chat_variable_invalid', 'preset_name_invalid', 'preset_settings_invalid', 'preset_not_found',
  'instruction_text_invalid', 'prompt_template_invalid',
  'gm_scene_unpublished', 'gm_response_length', 'response_blocked',
  'realm_invalid', 'realm_duplicate_id', 'realm_reference_missing', 'realm_id_taken', 'realm_not_found', 'realm_conflict',
  'realm_start_not_found', 'realm_variable_name_invalid', 'realm_variable_value_invalid',
  'agent_invalid', 'agent_input_invalid', 'agent_not_found', 'agent_conflict',
  'worker_not_found', 'worker_conflict', 'memory_worker_exists', 'chat_memory_conflict', 'chat_memory_empty', 'chat_memory_too_large', 'chat_memory_full',
  'persona_invalid', 'persona_not_found', 'persona_conflict',
  'preset_name_taken', 'preset_conflict', 'provider_key_invalid', 'provider_key_name_taken', 'provider_key_not_found',
  'model_catalog_selection_invalid', 'model_catalog_key_invalid', 'model_catalog_rejected',
  'model_catalog_rate_limit', 'model_catalog_unavailable',
  'custom_api_url_invalid', 'tokenizer_repo_invalid', 'openrouter_endpoints_unavailable',
  'world_search_settings_invalid', 'world_embeddings_unavailable', 'world_index_conflict',
] as const;

export type LlmErrorCode = (typeof llmErrorCodes)[number];
export type ApiErrorCode = (typeof apiErrorCodes)[number];
export type ErrorBody<Code extends ApiErrorCode = ApiErrorCode> = { code: Code; field?: string };

export function errorBody<Code extends ApiErrorCode>(code: Code, field?: string): ErrorBody<Code> {
  return field === undefined ? { code } : { code, field };
}

const knownApiErrors: ReadonlySet<string> = new Set(apiErrorCodes);
const knownLlmErrors: ReadonlySet<string> = new Set(llmErrorCodes);

export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === 'string' && knownApiErrors.has(value);
}

export function isLlmErrorCode(value: unknown): value is LlmErrorCode {
  return typeof value === 'string' && knownLlmErrors.has(value);
}

export class CodedError<Code extends string = string> extends Error {
  constructor(
    public readonly code: Code,
    public readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(code);
    this.name = new.target.name;
  }
}
