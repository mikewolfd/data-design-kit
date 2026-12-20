import { createNoEvalJsonSchemaValidator } from '../lib/json-schema';

/**
 * Cloudflare Workers (`workerd`) drop-in replacement for `@modelcontextprotocol/sdk`'s
 * `AjvJsonSchemaValidator`, preventing `ajv` (`new Function`) from being bundled or executed.
 */
export class AjvJsonSchemaValidator {
  private readonly validator = createNoEvalJsonSchemaValidator();

  getValidator<T>(schema: Record<string, unknown>) {
    return this.validator.getValidator<T>(schema);
  }
}
