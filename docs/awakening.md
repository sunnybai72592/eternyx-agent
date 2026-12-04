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

## Fixed live local acceptance
Run only with a trusted installed Ollama server on IPv4 loopback. Configure Ollama local-only mode (OLLAMA_NO_CLOUD=1 in the server environment, then restart and confirm the server log says cloud disabled). The acceptance client cannot independently attest server egress or prove that a reported model digest represents actual model weights. Run ollama list first; no automatic install or download. Verify free disk/RAM before any separate download. Set ETERNYX_LOCAL_MODEL=1, ETERNYX_MODEL to an exact installed tag, and ETERNYX_ACCEPT_LOCAL_SYNTHETIC=I_CONFIRM_OFFLINE_AND_APPROVE_FIXED_SYNTHETIC_CASES. Run npm.cmd run accept:local-model in PowerShell. Three fixed synthetic requests: exact integer sum, exact literal text stats, and unsupported email. Only the two exact fixture manifests can receive a one-time approval; any semantic mismatch or model digest change stops the run. No actual email, account, cloud request, arbitrary prompt, or other operation. Output is a bounded report of model tag, reported digest, case outcomes and verified synthetic outputs. A pass demonstrates only this narrow local model path. CI uses mock loopback HTTP; it cannot establish real inference. Remove the acceptance environment variable after the run. Hosted preview remains static. References: https://docs.ollama.com/api/tags and https://docs.ollama.com/faq.
