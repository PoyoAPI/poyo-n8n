# n8n-nodes-poyo

Use [PoYo](https://poyo.ai) in n8n to look up models, submit generation tasks, retrieve results, upload files and send chat requests. The node uses one PoYo account and connects directly to the PoYo API.

## Install and connect

1. On self-hosted n8n with community packages enabled, open **Settings → Community Nodes → Install** and enter `n8n-nodes-poyo`. On n8n Cloud, availability depends on verification and workspace settings.
2. Create a key on the [PoYo API key page](https://poyo.ai/dashboard/api-key). In n8n, create a **PoYo API** credential. Paste the key without a Bearer prefix. Keep **Base URL** at `https://api.poyo.ai`. Only use a different host if you trust it with your key.
3. Test the credential. This reads the [account balance](https://docs.poyo.ai/api-manual/account-management/user-balance). For signed callbacks, also set **Webhook Secret** as described below. Store secrets only in credentials.

## Choose an operation

| Resource | Operations | Result |
| --- | --- | --- |
| Account | Get Balance | Available credits |
| Model | Get Many, Get | One item per catalog entry, or a model schema and examples |
| Job | Submit, Get Status, Wait Until Done, Run and Wait | Task ID, status or completed task |
| File | Upload Binary, Download | Uploaded file metadata or an n8n binary field |
| Chat | Create Completion | Native, non-streaming response |
| Webhook | Verify Signature | Verified task ID and timestamp |

Use **Model → Get Many → Additional Options** to search or filter the live catalog. Use **Model → Get** to inspect `input_schema` for a specific API model ID. New nodes use **From List** or **By ID**. Version 1 workflows retain their existing model strings and top-level catalog filters.

## Run a job

Import [Run and Wait](https://github.com/PoyoAPI/poyo-n8n/blob/main/workflows/poyo-run-and-wait.json) with **Import from File**, choose your credential and review the inputs before executing. **Running generation or chat can spend credits.** See [current pricing](https://poyo.ai/pricing).

For **Job → Run and Wait**, choose a model and put only the inner `input` object in **Input JSON**. The node supplies `model` and wraps the input. **Generic JSON** preserves nested fields. In other modes, a nonempty **Prompt** or **Media URLs** overrides the matching JSON field. Set **Media Input Field** to the exact field name. Use one URL for `audio_url` and one URL per line for `image_urls`. For structured inputs or data URIs use JSON.

| Model and schema | Example Input JSON |
| --- | --- |
| [gpt-image-2](https://poyo.ai/models/gpt-image-2/llms.txt) | `{"prompt":"A ceramic cup on a blue table","size":"1:1"}` |
| [seedance-2.6](https://poyo.ai/models/seedance-2-6/llms.txt) | `{"prompt":"A boat crosses a lake","duration":5,"generate_audio":false}` |
| [meshy-7.5-text-to-3d](https://poyo.ai/models/meshy-7-5/llms.txt) | `{"prompt":"A wooden toy boat"}` |
| [elevenlabs-scribe-v2](https://poyo.ai/models/elevenlabs-scribe-v2/llms.txt) | `{"audio_url":"https://example.org/interview.mp3","diarize":true}` (replace the URL) |
| [omni-moderation-latest](https://poyo.ai/models/omni-moderation-latest/llms.txt) | `{"prompt":"A new bicycle"}` |

**Submit** returns a task ID immediately. Map it into **Task ID** with `{{ $json.task_id }}`. **Get Status** reads a single snapshot, including a failed task's `error_message`. Both wait operations poll through `not_started` and `running`, return on `finished` and stop with a message on `failed`. By default they poll every 3 seconds for up to 60 minutes. The workflow's execution limit may be shorter. For longer tasks use callbacks.

For [Suno actions](https://docs.poyo.ai/api-manual/music-series/overview), choose **Result Endpoint → Suno Music Detail** when querying an existing ID. Run and Wait selects it automatically for documented Suno models. For other jobs use [Task Status](https://docs.poyo.ai/api-manual/task-management/status).

Read `files` or structured `output` according to the schema. To download a media result, use **File → Download** with `{{ $json.files[0].file_url }}` if present. Some results use `audio_url` or `voice_id`. Use trusted URLs only. Downloads use a separate request without PoYo credentials. To supply local media, pass an n8n binary field into **File → Upload Binary** and use the returned URL.

## Chat

Choose the protocol before the model. See the [compatibility table](https://docs.poyo.ai/api-manual/chat-series/overview). The node provides the model ID and disables streaming. Gemini uses the model ID in the URL.

| Protocol | Example model | Request JSON |
| --- | --- | --- |
| OpenAI Chat | gpt-6.3-astra | `{"messages":[{"role":"user","content":"Hello"}]}` |
| OpenAI Responses | gpt-5-6-sol | `{"input":"Hello"}` |
| Anthropic | claude-opus-5-6 | `{"max_tokens":128,"messages":[{"role":"user","content":"Hello"}]}` |
| Gemini | gemini-4-neon | `{"contents":[{"role":"user","parts":[{"text":"Hello"}]}]}` |

Job, Model and Chat preserve the full result by default. **Simplify** keeps up to ten top-level fields. As an AI tool, choose **Raw**, **Simplified** or **Selected Fields** under **Output**. Selected fields retain the identifier when present.

## Signed callbacks

Import [Verify callback and get result](https://github.com/PoyoAPI/poyo-n8n/blob/main/workflows/poyo-webhook-result.json). Select the credential on both PoYo steps. Set **Webhook Secret** to the webhook HMAC key described in the [callback guide](https://docs.poyo.ai/api-manual/task-management/webhooks). Send the receiving webhook URL in **Job → Submit → Callback URL**. Use the test URL only while n8n is listening.

The verification step checks the task ID, timestamp and signature headers. Fetch the authoritative result with **Get Status** after verification. Deduplicate by task ID before triggering side effects. For Suno, change the final step's result endpoint.

## Troubleshooting

- **400 or 422** — Check the model ID, protocol and input types. PoYo can report a non-200 business code even with HTTP 200.
- **401 or 403** — Check the key and its IP restrictions. **402** indicates insufficient available credits or spending limits.
- **429** — Reduce concurrency. Transient read requests retry up to twice with backoff.
- **Timeout or missing task ID** — Check PoYo history before retrying. Resume polling with the existing ID. A submitted task may still run, and another submission can incur a second charge. The node does not replay POST requests. Workflow-level retries can still resubmit them.
- **Invalid or expired signature** — Check the webhook key, headers and receiver clock. The default allowed age is 300 seconds.

See [PoYo error codes](https://docs.poyo.ai/api-manual/error-codes) and the [n8n integration guide](https://docs.poyo.ai/integrations/n8n).

## Development

Run `npm ci`, `npm test`, `npm run lint`, `npm run build` and `npx @n8n/scan-community-package .`. Tests mock HTTP and need no key. Run `npm run dev` to inspect the node locally. This project uses the MIT license.
