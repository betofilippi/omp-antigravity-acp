# Upstream Patch Note: Defer Extension `--model provider/id:effort` Resolution

## Problem

In `packages/coding-agent/src/main.ts` (around lines 1538–1557 in OMP `19.4.1`), early CLI model validation runs **before** extensions finish calling `pi.registerProvider(...)`.

When a user launches OMP with an extension-registered provider and an explicit effort suffix — for example:

```bash
omp --model antigravity-native/gemini-4-neon:xhigh -p "hello"
```

`main.ts` hits the `else if (resolved.error)` branch:

```ts
} else if (resolved.error) {
	if (
		parsed.provider &&
		!parsed.model.includes(":") &&
		(modelRegistry.hasProvider(parsed.provider) || modelRegistry.hasProvider(parsed.provider.toLowerCase()))
	) {
		options.modelPattern = parsed.model.toLowerCase().startsWith(`${parsed.provider.toLowerCase()}/`)
			? parsed.model
			: `${parsed.provider}/${parsed.model}`;
	} else if (
		!parsed.provider &&
		((resolved.configuredPatterns?.length ?? 0) > 0 || !parsed.model.includes(":"))
	) {
		// Extensions may still register the model: defer resolution until they load.
		options.modelPattern = parsed.model;
	} else {
		exitWithError(resolved.error);
	}
}
```

Because `parsed.model.includes(":")` is `true` for `antigravity-native/gemini-4-neon:xhigh`, OMP refuses to defer resolution until extension loading and exits immediately with `Model not found`, even though:

1. `omp --model antigravity-native/gemini-4-neon --thinking xhigh` works, and
2. `task.agentModelOverrides` subagent pins with `:xhigh` work once extensions load.

## Minimal Upstream Fix

Allow deferral when `parsed.model` carries a valid trailing `:effort` selector (`minimal | low | medium | high | xhigh | max | off`) so post-extension `modelPattern` resolution parses both the extension-registered model and its requested effort level cleanly:

```diff
--- a/packages/coding-agent/src/main.ts
+++ b/packages/coding-agent/src/main.ts
@@ -1536,19 +1536,21 @@
 			// Extensions may register an earlier configured role candidate.
 			options.modelPattern = parsed.model;
 		} else if (resolved.error) {
+			const suffix = parsed.model.includes(":") ? parsed.model.slice(parsed.model.lastIndexOf(":") + 1).toLowerCase() : undefined;
+			const hasDeferredEffortSuffix = suffix !== undefined && VALID_CLI_EFFORT_SUFFIXES.has(suffix);
 			if (
 				parsed.provider &&
-				!parsed.model.includes(":") &&
+				(!parsed.model.includes(":") || hasDeferredEffortSuffix) &&
 				// Provider-level knowledge: a discovery provider may hold no rows until refresh.
 				(modelRegistry.hasProvider(parsed.provider) || modelRegistry.hasProvider(parsed.provider.toLowerCase()))
 			) {
 				// Extensions and account discovery may still add the id; an unknown `--provider` fails here.
 				options.modelPattern = parsed.model.toLowerCase().startsWith(`${parsed.provider.toLowerCase()}/`)
 					? parsed.model
 					: `${parsed.provider}/${parsed.model}`;
 			} else if (
 				!parsed.provider &&
-				((resolved.configuredPatterns?.length ?? 0) > 0 || !parsed.model.includes(":"))
+				((resolved.configuredPatterns?.length ?? 0) > 0 || !parsed.model.includes(":") || hasDeferredEffortSuffix)
 			) {
 				// Extensions may still register the model: defer resolution until they load.
 				options.modelPattern = parsed.model;
```

Where:

```ts
const VALID_CLI_EFFORT_SUFFIXES = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
```

And if the provider is STILL unknown after extensions load, post-extension resolution reports the exact same error.

## Verification Scenario

1. Register an extension provider `antigravity-native` with `gemini-4-neon` (`thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh"], requiresEffort: true }`).
2. Before patch: `omp --model antigravity-native/gemini-4-neon:xhigh -p "ping"` exits immediately with `"Model not found"`.
3. After patch: `omp --model antigravity-native/gemini-4-neon:xhigh -p "ping"` defers to post-extension model resolution, binds `antigravity-native/gemini-4-neon` with effort `xhigh`, and still fails fast on unknown providers or bogus suffixes like `:bogus`.
