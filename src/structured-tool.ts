import { parameterSchemaSpecToJsonSchema, type ParameterSchemaSpec, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'

export const JSON_RETRY_INSTRUCTION = 'Your previous response did not make one valid call to the requested tool. Do not spend output on analysis or reasoning. Immediately call that tool exactly once with complete arguments. Do not return an answer as text or markdown.'
export const STRING_ARRAY: ValueSchemaSpec = { type: 'array', items: { type: 'string' } }

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function toolSchema(parameters: ParameterSchemaSpec): Record<string, unknown> {
  return parameterSchemaSpecToJsonSchema(parameters) as unknown as Record<string, unknown>
}
