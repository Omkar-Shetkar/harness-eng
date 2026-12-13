- Add Skill for OpenWorker

```bash
npx @openworkerai/openworker-harness-builder --agent codex --project .
```

## Prompts

- Prompt to create an app on harness

```text
Use the openworker-harness-builder skill to build a small local file-organizing agent using the OpenWorker Harness SDK. This should be an web app that allows the user to input a directory name (defaulting to Downloads/). 
When the user hits an "Organize" button, first flatten the files in that folder and its subdirectories by moving every file to the root of that directory; after that, delete all of the (now empty) subdirectories. Then examine the files and create appropriate subfolders to move the files into; during this step, have the UI show the user what the agent is doing by listing each tool call. 
Make sure every file is moved into some subdirectory automatically. 
Create and give the agent harness tools to list a directory, read a file, create a subdirectory, remove an empty subdirectory, and move a file.
```

- Adding guardrails

```text
Use the openworker-harness-builder skill to add guardrails to the file organizer's tool for reading a file's contents.
If a file name is .env or ends in .key, reject any tool call to read the file contents. 
For all other files, use come appropriate regular expressions to check if they contain API keys; if so, flag the file as confidential and redact every API key before the LLM sees it. 
The confidential files described here should be moved to a Confidential subfolder (create it if needed); but have the agent ask me for approval before moving any file into Confidential.
```

- Using memory
```text
Use the openworker-harness-builder skill to add memory to the app. 
If there is more than one reasonable way to organize the files, ask me 1-2 multiple-choice questions in the web app to get my preference. 
Save my answer in memory, and next time use my saved preferences or choose a sensible default for ambiguous files without asking again.
```

![alt text](image.png)