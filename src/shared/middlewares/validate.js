/**
 * Express middleware that validates req.params, req.query, and req.body against Zod schemas.
 * Replaces validated request parts with parsed output and forwards validation errors to next(err).
 *
 * @param {{ body?: import('zod').ZodTypeAny, query?: import('zod').ZodTypeAny, params?: import('zod').ZodTypeAny }} schemas
 * @returns {import('express').RequestHandler}
 */
export function validate(schemas = {}) {
  const parts = ['params', 'query', 'body'];

  return async (req, _res, next) => {
    try {
      for (const part of parts) {
        const schema = schemas[part];
        if (!schema) continue;

        const parsed = await schema.parseAsync(req[part]);

        if (part === 'query') {
          // Express 5 defines req.query as a getter-only property on express.request.
          Object.defineProperty(req, 'query', {
            value: parsed,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        } else {
          req[part] = parsed;
        }
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}

export default validate;
