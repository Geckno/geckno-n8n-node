# Geckno for n8n

[Geckno](https://geckno.com) lets a person accept or reject what your AI wrote. This node puts that step in an n8n workflow: it sends a text to Geckno, the workflow waits, and it goes on once somebody decided.

**Not on npm yet.** Version 0.1.0 is for trying it out. It checks text only, and Geckno publishes nothing: what happens after an accept is up to your own next steps.

## The three outputs

| Output          | When                                                  |
| --------------- | ----------------------------------------------------- |
| **Accepted**    | Everybody your Geckno flow asks for said yes          |
| **Rejected**    | Somebody said no                                      |
| **No Decision** | The time limit passed, or somebody discarded the item |

Each output carries your own data, with the answer beside it under `geckno`:

| Field        | What it is                                                    |
| ------------ | ------------------------------------------------------------- |
| `state`      | `completed`, `rejected`, `expired` or `discarded`             |
| `comment`    | What the reviewer wrote                                       |
| `reasons`    | The reject reasons the reviewer picked                        |
| `points`     | What the reviewer said about particular words, with the words |
| `decided_at` | When the last decision was made                               |
| `item_id`    | The item in Geckno                                            |

Files that came in with the item are not passed on. Read them from the earlier step.

## What you need

- A Geckno workspace.
- n8n 2.39.0 or newer. An older n8n drops a reject without a word, so the node refuses to send from one.
- An n8n that Geckno can reach over public https. n8n Cloud is. If you host n8n yourself, set `WEBHOOK_URL` to its public address. An n8n on your own laptop cannot be called back, and the node says so before it sends anything.

## Install

Until it is on npm, build it and install the file it makes. You need Node.js 22.

```bash
git clone https://github.com/Geckno/geckno-n8n-node.git
cd geckno-n8n-node
npm ci --ignore-scripts
npm run build
npm pack
```

Then, on the machine that runs n8n, and as the user that runs it:

```bash
mkdir -p ~/.n8n/nodes
cd ~/.n8n/nodes
npm install --legacy-peer-deps /path/to/geckno-n8n-nodes-geckno-0.1.0.tgz
```

Start n8n again and search for "Geckno" when you add a step. n8n Cloud installs nodes from npm only, so it has to wait.

## Sign in

1. In Geckno, open Settings and then API keys, and make a key for the client whose work you send.
2. In n8n, add a credential of the type "Geckno API" and paste the key ID and the key secret. Geckno shows the secret once.
3. Press Test. n8n asks Geckno whether it knows the key.

Leave Address as it is, unless Geckno gave you another one.

## Use it

Fill in the text, what kind of content it is, and which AI wrote it. The rest is optional:

- **Change to Existing Text** also takes the current text, so the reviewer sees word by word what changed.
- **Time Limit** ends the review after a number of hours. No answer is never a yes: the workflow goes on at No Decision.
- **Thread Key** ties attempts together. Send a new text with the same key after a reject, and the reviewer sees it as the next attempt at the same item.

Two workflows to import, in [`examples`](examples):

- [`simple-review.json`](examples/simple-review.json): a person checks a text.
- [`rewrite-after-reject.json`](examples/rewrite-after-reject.json): the AI gets the comment and writes a new version, until somebody accepts.

## Good to know

- **One item per run.** With more, the node stops before it sends anything. Put the step and every step after it in a workflow of its own. Call that with "Execute Sub-workflow", set to run once for each item, with "Wait for Sub-Workflow Completion" off. The steps after the review belong inside, because a workflow that waits for its sub-workflows goes on at the first answer and drops the rest.
- **The answer can take about half a minute** to reach n8n after somebody decided.
- **If Geckno cannot reach your n8n, it tries again for about seven hours.** After that nothing wakes the workflow. Look the item up in Geckno and start the workflow again.
- **A text Geckno does not take stops the step,** with the reason in Geckno's own words. With "On Error" set to Continue, it goes on at No Decision with the reason under `error`, never at Accepted.
- **Retry On Fail is safe.** The same step in the same run never makes a second item. It does nothing while "On Error" is set to Continue: n8n then sees no error to retry.
- **The same text twice on one thread is refused** while the first is still open or was just rejected.
- **A newer attempt replaces an older one.** If another workflow sends to the same thread key, the older run keeps waiting.
- **A disabled Geckno step lets everything through at Accepted.** That is how n8n treats every disabled step, so disconnect it instead.
- **It is not a tool for AI agents.** An agent cannot wait for the answer, and would read "sent" as "approved".

## How it stays honest

Geckno's call to n8n says only that something changed. The node then asks Geckno itself, with a request signed with your key, and goes on only when the answer is about the very text this run sent. So a forged call cannot fake an accept.

The key secret is never sent. It signs each request with HMAC-SHA256. The node has no dependencies and talks to Geckno only.

## Develop

```bash
npm ci --ignore-scripts
npm run lint
npm test
```

`tests/contract-example.json` is the example from Geckno's own contract. A test signs it again and compares, so this copy of the signature cannot drift.

## License

[MIT](LICENSE)
