# Journal image providers

Open **Settings → Image generation**. Dreamina is still the default and uses the personal CLI connection, a canvas draft and a confirmed credit ceiling. The other options work without that connection.

## Direct the artwork

In a saved story, open **Campaign art direction**. Choose a style (cinematic realism by default) or describe a **Custom** style in up to 600 characters. Under **Instructions for**, edit the scene, portrait and location separately. Each accepts 800 characters of plain instructions. For example, try “Frame the action through the rigging, with a low horizon.” Leave an instruction blank to use its default. Choose **Save direction**. These settings follow this story across browsers, unlike the picture provider and model.

**Local only** needs no text provider. Opening a new illustration prepares an editable prompt on the server for free. Check the chosen moment, anatomy, clothing and landmarks: name matching and visual descriptions are conservative and can miss details. You can always type your own prompt.

For an optional second version, choose a configured **Prompt text model** and save. This does not change the narrator or picture model. **AI draft** sends selected story details, art instructions and the current prompt to the named text provider. **Regenerate** sends the current preview instead of the original prompt. Each request may cost money, even if you ignore the reply. Check the model and connection again if they change. If the profile disappears, switch to local drafting or configure one in **Settings → Models**.

Edit the preview and choose **Use this draft** or **Keep original**. Neither orders a picture. **Cancel** discards your edits; unsaved drafts do not survive a page reload. Reopening a saved review shows its original terms. Choose **Edit prompt** to prepare a different review.

## Choose and approve an image

| Image provider | Server key | Default model | Portrait / passage or place |
| --- | --- | --- | --- |
| [OpenAI Images](https://developers.openai.com/api/docs/guides/image-generation) | `OPENAI_API_KEY` | `gpt-image-2.5-flare` | 1024×1536 / 1536×1024 |
| [OpenRouter Images](https://openrouter.ai/docs/guides/overview/multimodal/image-generation) | `OPENROUTER_API_KEY` | `black-forest-labs/flux.2-pro` | 3:4 / 16:9 |

Set the matching environment variable for the server process, or add the name and value to the existing `llmApiKeys` object in the server's private `mythengine.config.json`. Environment values take precedence. Restart the server and reopen settings. **Key configured** only confirms presence, not funds or access. Anyone with access to generation in this library can spend against that account. Never put a key in the prompt.

Choose **Illustrate** on a saved passage, or **Generate** in a character or location picture menu. Choose a provider and model and edit the prompt. For either API, **Review image** saves the review on the story server. **Approve & generate** sends the reviewed prompt and model for one image. The provider bills the server account at its rates; there is no quoted price or cap. Edit the prompt to change providers or refresh a review after replacing a key. Dreamina instead sends the prompt to its canvas at **Get price** and needs approval of the credit limit before generation.

If the connection drops, reopen the same request and use **Check request**. This never submits again. After a server interruption a saved asset can still be attached, but an API response lost before storage cannot be recovered. Check provider billing before approving a new request. A newer character or place edit takes priority over a generated picture.

If Dreamina is disconnected, you can choose a different provider on the interrupted request. Saving a separate review makes it the newest request in the journal. It does not cancel the original or undo a charge. Check the Dreamina canvas first if you want to recover that picture.
