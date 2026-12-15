# Draft the same public prompt in separate Ego spaces

With Node.js and `ego-browser` on PATH, from this skill's directory:

```sh
printf '%s' 'Where can I buy collectible coins in Hungary?' | node scripts/ai-spaces.mjs chatgpt claude gemini perplexity
```

Include `codex` to open the Codex web task composer, distinct from ChatGPT.
Names are deduplicated. Each invocation opens fresh spaces in the current browser
profile; these are not isolated accounts. The prompt is read from stdin (1–8000
characters after trimming). Use only text you can share with all selected sites:
providers may store drafts even before sending.

Read the JSON array by provider and taskSpaceId. `draft` means the visible
composer contained the prompt, not that it was sent. Check the account, plan,
target project and available allowance before manually sending. No model API
key, automatic submission, paid fallback, or sign-in automation is used.

`login-required`, `redirected`, `existing-draft`, `composer-unavailable`,
`not-verified` or `unavailable` means inspect that space manually. A prompt
may already be present if verification failed. Never count these outcomes as
answers or evidence that a provider omitted a shop.
