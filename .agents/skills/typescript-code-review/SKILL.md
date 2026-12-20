---
name: typescript-code-review
description: Review TypeScript for type safety, security, performance, maintainability. Makes invalid states unrepresentable via branded types, discriminated unions, template literals, satisfies, infer. Use for TypeScript review, type audits, antipatterns, type-level correctness.
---

# TypeScript Code Review

Review TypeScript code with a focus on **making invalid states unrepresentable**. The type system is the most powerful correctness tool available — when types prevent invalid states at compile time, LLMs and humans alike produce fewer bugs because mistakes don't compile.

## Review Workflow

Copy this checklist and track progress:

```
TypeScript Review Progress:
- [ ] Step 1: Check tsconfig.json strictness
- [ ] Step 2: Audit for impossible-state patterns
- [ ] Step 3: Scan for type safety issues
- [ ] Step 4: Check for security vulnerabilities
- [ ] Step 5: Identify performance problems
- [ ] Step 6: Evaluate code quality and patterns
- [ ] Step 7: Structure findings with severity levels
```

### Step 1: Check tsconfig Configuration

Read tsconfig.json first — it establishes the type-safety baseline. `npx tsc --showConfig -p <tsconfig>` prints the effective options, including anything inherited through `extends`.

**Minimum required**:
```json
{
  "compilerOptions": {
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitReturns": true,
    "noFallthroughCasesInSwitch": true
  }
}
```

Flag missing strict settings. Document which checks are disabled and why. `noImplicitReturns` also catches `return Promise.reject(...)` inside a `new Promise` executor, which leaves the promise pending forever.

**TypeScript 6/7 defaults and removals** — configs written for 5.x need a second look:

- `strict` defaults to `true` since 6.0, so the finding is an explicit `"strict": false`, not a missing flag.
- `types` defaults to `[]`. Code that uses globals like `process` or `describe` needs an explicit list such as `"types": ["node"]`.
- `rootDir` defaults to the tsconfig's directory. Sources under `src/` need `"rootDir": "./src"`, or output moves to `build/src/`.
- TS 7 rejects these options, and 6.0 errors unless `"ignoreDeprecations": "6.0"` is set: `target: es5`, `downlevelIteration`, `moduleResolution: node`/`node10`/`classic`, `module: amd`/`umd`/`systemjs`/`none`, `baseUrl`, `outFile`, `esModuleInterop: false`, `allowSyntheticDefaultImports: false`, `alwaysStrict: false`. Treat any of them as a blocker for TS 7.

Opt-in, not baseline: `verbatimModuleSyntax` makes the compiler enforce `import type` (Step 6). `erasableSyntaxOnly` only pays off when `.ts` files run through type stripping instead of `tsc`. `isolatedDeclarations` only pays off when other builds wait on this project's `.d.ts`. Don't flag their absence.

### Step 2: Audit for Impossible-State Patterns

This is the highest-value review area. Improving types to make invalid states unrepresentable is the single most impactful change for long-term maintainability — especially when LLMs edit the codebase, because the compiler catches mistakes before they ship.

For detailed patterns and examples, see [references/impossible-states.md](references/impossible-states.md).

**Check for these opportunities**:

1. **Branded types** — Are domain primitives distinguished? A `UserId` and `OrderId` are both strings but must not be interchangeable. See [references/impossible-states.md](references/impossible-states.md) for branded type patterns.

2. **Discriminated unions with mutual exclusion** — Can two properties be set simultaneously when only one should be? Use `type` discriminators and `?: never` to make invalid combinations unrepresentable.

3. **`never` for exhaustiveness** — Do switch statements cover all cases? A `default: const exhaustive: never = value` pattern ensures new union members trigger compile errors.

4. **`satisfies` over type assertions** — Does `as X` lose literal type information? `satisfies` validates structure while preserving narrow types.

5. **Template literal types** — Are string formats (CSS values, API paths, event names) typed as `string` when they could be constrained to valid patterns?

6. **Literal unions with `string & {}`** — Could autocomplete be improved while still accepting unknown values? `type MimeType = 'image/png' | 'image/jpeg' | (string & {})` gives IDE suggestions without restricting valid inputs.

7. **`infer` for type extraction** — Are complex types manually constructed when they could be derived from source types using conditional inference?

### Step 3: Type Safety Scan

Search for these issues in order of severity:

1. **`any` usage** — Replace with `unknown` + type guards or proper interfaces. Every `any` makes invalid states representable.
2. **Unsafe type assertions** — `as X` bypasses the type system. Prefer type guards, `satisfies`, or narrowing.
3. **Type predicates over `filter(Boolean)`** — Replace `.filter(Boolean) as X[]` with `.filter((n): n is X => condition)` to preserve narrowing without a manual cast.
4. **Missing return types** — Explicit return types catch errors at function boundaries.
5. **Improper null handling** — Use `?.` and `??` instead of manual checks. Check array index access with `noUncheckedIndexedAccess`.
6. **Unnarrowed unions** — Discriminated unions need a `type` field for reliable narrowing. See [references/common-antipatterns.md](references/common-antipatterns.md).
7. **Runtime/runtime type sync** — Are type definitions and runtime values defined separately? Use `as const` + `typeof X[number]` to derive types from a single runtime source, or Zod schemas with `z.infer<>` as the single source of truth.
8. **Missing runtime validation at trust boundaries** — External data (API responses, form input, env vars) needs runtime validation. Define schemas once with Zod and infer types: `type User = z.infer<typeof UserSchema>`. Use `parse` at trust boundaries (throws on invalid) and `safeParse` for user input (expected failures).

### Step 4: Security Review

Check for high-impact issues first. See [references/security-checklist.md](references/security-checklist.md).

1. **SQL/NoSQL injection** — String concatenation in queries → parameterized queries.
2. **XSS** — `innerHTML` with unsanitized input → `textContent` or DOMPurify.
3. **Hardcoded secrets** — Source code secrets → environment variables with Zod validation.
4. **Path traversal** — Unvalidated file paths → normalize and validate against base directory.
5. **Missing input validation** — External data needs runtime validation at trust boundaries (Zod, io-ts).

### Step 5: Performance Review

See [references/performance-tips.md](references/performance-tips.md).

1. **Sequential awaits** — `Promise.all` for independent operations.
2. **O(n²) algorithms** — `Map`/`Set` for O(1) lookups.
3. **Memory leaks** — Event listeners, subscriptions, timers without cleanup.
4. **Bundle size** — Named imports over whole-library. Dynamic imports for heavy modules.
5. **React specifics** — Missing `memo`/`useMemo`/`useCallback`, unstable object deps.
6. **Loops** — Prefer `for...of` over `forEach` for performance and clarity. Use `map`/`filter`/`reduce` when constructing new collections.
7. **String building** — Prefer template literals over string concatenation (`+`). Template literals are faster and more readable.

### Step 6: Code Quality Evaluation

1. **Naming** — camelCase variables/functions, PascalCase types/interfaces. Use `is`/`has` prefixes for booleans (`isActive`, `hasPermission`). Names should reveal intent: `isLegalDrinkingAge()` over `isOverEighteen()`.
2. **Immutability** — `const`, `readonly`, spread over mutation. `readonly T[]` for input arrays. Prefer pure functions (same input → same output, no side effects).
3. **Magic numbers** — Replace unnamed literals with named constants: `const MS_PER_DAY = 24 * 60 * 60 * 1000;` instead of `86400000`.
4. **Function parameters** — Limit to 2-3 parameters. Use object parameters for more. Avoid boolean flags that change behavior — split into separate functions or use discriminated unions.
5. **Error handling** — Catch `unknown` errors. Throw `Error` objects (custom error classes for domain). Never throw strings or plain objects.
6. **Import hygiene** — `import type` for type-only imports. No barrel exports that load everything.
7. **Modern patterns** — `satisfies`, `as const`, template literal types, branded types.
8. **Control flow** — Always use block statements (`{}`) for if/for/while — no single-line bodies. Prefer early returns over nested if/else chains. No dangling else blocks after return.
9. **No non-null assertions** — Avoid `!` on property access. Use `?.`, `??`, or explicit null checks. Indexed array access (`arr[i]!`) and `Map.get()!` are acceptable workarounds for `noUncheckedIndexedAccess`.
10. **No eval or Function constructor** — Never use `eval()` or `new Function()` — they allow arbitrary code execution, disable tree-shaking, and defeat static analysis.

### Step 7: Structure Findings

```markdown
## Summary
[1-2 sentence overview and main concern]

## Critical Issues 🔴
[Must-fix: security, type errors, bugs]

## Important Improvements 🟡
[Should-fix: impossible-state patterns, anti-patterns, maintainability]

## Suggestions 🔵
[Nice-to-have: style, modern syntax, minor optimizations]

## Positive Observations ✅
[What the code does well]

## Detailed Findings
### [Category]
**File**: `path/to/file.ts:line`
- **Issue**: [Description]
- **Current**:
  ```typescript
  [code]
  ```
- **Recommended**:
  ```typescript
  [code]
  ```
- **Reasoning**: [Why]
```

## Framework-Specific Checks

**React + TypeScript**:
- Component prop interfaces over inline types
- Proper hook return types (`useState<User | null>(null)`)
- Event handler types (`React.MouseEvent<HTMLButtonElement>`)
- `useRef<HTMLDivElement>(null)` for DOM refs
- `React.ReactNode` for children, not `React.ReactElement`

**Node.js + TypeScript**:
- Typed Express/Fastify handlers
- Async error handling middleware
- Zod-validated environment variables at startup
- Database result typing (never `any` from query results)

## Automated Checks

Gates must pass. Prefer the repo's own scripts (here `npm run typecheck` and `npm run lint`), which already know every tsconfig and lint path:

```bash
npx tsc --noEmit                          # Type-checks tsconfig.json only
npx tsc --noEmit -p tsconfig.test.json    # Every other tsconfig needs its own run
npx eslint src/ tests/ scripts/           # Flat config picks file types from eslint.config.js
```

Use `npx tsc`, not a global `tsc`. When TypeScript 7 is installed beside the TypeScript 6 API package, `npx tsc` is the native TS 7 compiler, while typescript-eslint's type-aware rules still run on the TS 6 API. So `tsc` is the only TS 7 type check, and lint can't stand in for it. Don't lint `.` with `--ext .ts,.tsx`. In flat config, `--ext` only adds extensions on top of `eslint.config.js`, and `.` pulls in files the config never meant to lint.

Reports need triage. A non-zero exit means they found something, not that they broke:

```bash
npx ts-prune                                 # Possibly unused exports
npx knip --dependencies                      # Unused or unlisted dependencies (depcheck is unmaintained)
npx madge --circular --extensions ts src/    # Import cycles; without --extensions ts it scans 0 .ts files
```