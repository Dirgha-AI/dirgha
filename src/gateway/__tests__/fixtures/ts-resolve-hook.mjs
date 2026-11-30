/**
 * Resolve hook for the offline audit concurrency fixture.
 *
 * Source modules use NodeNext `.js` specifiers that point at `.ts` files. Node
 * can strip the types natively, but its resolver deliberately does not rewrite
 * those specifiers. Fall back to the `.ts` file only when the literal `.js`
 * target does not exist, so built JS still wins when present.
 */
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND" || !specifier.endsWith(".js")) throw error;
    try {
      return await nextResolve(`${specifier.slice(0, -3)}.ts`, context);
    } catch {
      throw error;
    }
  }
}
