# Journal image providers

Open **Settings → Image generation**. Dreamina is still the default and uses the personal CLI connection, a canvas draft and a confirmed credit ceiling. The other options work without that connection.

| Image provider | Server key | Model | Portrait / passage or place |
| --- | --- | --- | --- |
| [OpenAI Images](https://developers.openai.com/api/docs/guides/image-generation) | `OPENAI_API_KEY` | `gpt-image-2.5-flare` | 1024×1536 / 1536×1024 |
| [OpenRouter Images](https://openrouter.ai/docs/guides/overview/multimodal/image-generation) | `OPENROUTER_API_KEY` | `black-forest-labs/flux.2-pro` | 3:4 / 16:9 |

Set the matching environment variable for the server process, or add the name and value to the existing `llmApiKeys` object in the server's private `mythengine.config.json`. Environment values take precedence. Restart the server and reopen settings. **Key configured** only confirms presence, not funds or access. Anyone with access to generation in this library can spend against that account. Never put a key in the prompt.

Choose **Illustrate** on a saved passage, or **Generate** in a character or location picture menu. Choose a provider and edit the prompt. For either API, **Review image** saves the review locally. **Approve & generate** sends the displayed prompt for one image. The provider bills the server account at its rates; there is no quoted price or cap. Edit the prompt to change providers or refresh a review after replacing a key.

If the connection drops, reopen the same request and use **Check request**. This never submits again. After a server interruption a saved asset can still be attached, but an API response lost before storage cannot be recovered. Check provider billing before approving a new request. A newer character or place edit takes priority over a generated picture.

If Dreamina is disconnected, you can choose a different provider on the interrupted request. Saving a separate review makes it the newest request in the journal. It does not cancel the original or undo a charge. Check the Dreamina canvas first if you want to recover that picture.
