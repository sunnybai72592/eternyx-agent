# Awakening: model-independent planning gateway

The first model adapter targets a trusted locally installed Ollama server using its documented /api/chat JSON response. It is disabled unless ETERNYX_LOCAL_MODEL=1 and an explicit local model tag is provided. The gateway never pulls models, uses a remote API key or runs model-proposed tools. The adapter connects only to 127.0.0.1, rejects redirects, limits response bytes and time, and requests bounded generation. Configure Ollama itself with cloud features disabled; the client cannot guarantee the behavior of another process. No real model is installed by CI.

The planner preserves the original objective and validates proposed tasks with the Genesis registry. A valid result is awaiting_review, not executed; a human must review semantic accuracy and separately authorize any later execution. Unsupported objectives can return a reason. The model adapter is interchangeable but trusted code, not a sandbox. No provider fallback, external actions, inference billing, remote API, persistent memory or production deployment.

## Local Windows trial (optional)
Use a trusted Ollama installation and an already installed local model. Disable Ollama cloud features before starting the server, verify the model is local with ollama list. Do not download models until disk and RAM are checked. Example (only if that model is already present):

```powershell
$env:ETERNYX_LOCAL_MODEL="1"
$env:ETERNYX_MODEL="qwen2.5:0.5b"
npm.cmd run plan -- "Add 12, 25 and 8"
Remove-Item Env:ETERNYX_LOCAL_MODEL
Remove-Item Env:ETERNYX_MODEL
```

Use synthetic data for the first test. CI exercises the model adapter via a loopback HTTP test server returning synthetic responses; it does not prove real model inference or planning accuracy. Record a separate live local acceptance before claiming real AI execution.

Reference: https://docs.ollama.com/api/chat
