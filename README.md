# Geckno for n8n

[Geckno](https://geckno.com) lets a person accept or reject what your AI made. This node puts that step in an n8n workflow: it sends a text, a picture or a file to Geckno, the workflow waits, and it goes on once somebody decided.

**Not on npm yet.** Version 0.1.0 is for trying it out. After an accept your own next steps take over, or Geckno publishes the work itself on a platform you connected there.

## The outputs

| Output             | When                                                                               |
| ------------------ | ---------------------------------------------------------------------------------- |
| **Accepted**       | Everybody your Geckno flow asks for said yes. If Geckno publishes: when it is done |
| **Rejected**       | Somebody said no                                                                   |
| **No Decision**    | The time limit passed, or somebody discarded the item                              |
| **Publish Failed** | Only if Geckno publishes: it was accepted, and the platform did not take it        |

Each output carries your own data, with the answer beside it under `geckno`:

| Field        | What it is                                                     |
| ------------ | -------------------------------------------------------------- |
| `state`      | `completed`, `published`, `rejected`, `expired` or `discarded` |
| `comment`    | What the reviewer wrote                                        |
| `reasons`    | The reject reasons the reviewer picked                         |
| `points`     | What the reviewer said about particular words, with the words  |
| `decided_by` | Who made it, by the name Geckno shows                          |
| `decided_at` | When the last decision was made                                |
| `item_id`    | The item in Geckno                                             |
| `review_url` | The item's page in Geckno, for a person who can log in         |

If Geckno publishes, `publish` says how that went: a `url` when the platform gave the address of what is live, and a `code` when it failed.

Files that came in with the item go along too, so a step after Accepted can use the picture somebody looked at.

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

1. In n8n, add a credential of the type "Geckno OAuth2 API" and press Connect.
2. Log in to Geckno, pick the client whose work you send and press Allow. You need to be somebody who may manage keys.

n8n then holds an ordinary Geckno key. You find it on the API keys page in Geckno, where you can also take it back.

You can also paste a key. Make one on the API keys page, choose "Key ID and Secret" in the step, and paste both in a credential of the type "Geckno API". Geckno shows the secret once.

Leave Address as it is, unless Geckno gave you another one.

## Use it

**After an Accept** decides who takes over: your next steps, or Geckno.

Pick **What to Review**, fill it in, and say which AI made it:

| What to Review          | What you give                                           |
| ----------------------- | ------------------------------------------------------- |
| **Text**                | Markdown, plain text or HTML                            |
| **Fields (JSON)**       | An object with named fields, such as a title and a body |
| **Spreadsheet (CSV)**   | CSV text. The reviewer sees a table                     |
| **Code**                | The code. The reviewer sees it in a code block          |
| **Picture**             | A PNG, JPEG, WebP or GIF from an earlier step           |
| **Office File**         | A Word, Excel or PowerPoint file from an earlier step   |
| **Post With a Picture** | A caption, and one picture from an earlier step         |

For a file, **Input Binary Field** is the name of the field that holds it. If your workflow keeps its files inside the JSON, that is a path such as `_files.data`. A file is 8 MB at most, a GIF 4 MB, and Geckno refuses a picture that says where it was taken. A file is always new: there is no comparison with an older one.

The rest is optional:

- **Change to What Is There** also takes the current content, so the reviewer sees word by word what changed.
- **Preview PDF: Input Binary Field** shows the reviewer a PDF below the content, such as the page as it will look. Nothing publishes it.
- **Time Limit** ends the review after a number of hours. No answer is never a yes: the workflow goes on at No Decision.
- **Thread Key** ties attempts together. Send a new text with the same key after a reject, and the reviewer sees it as the next attempt at the same item.

### Let Geckno publish it

Choose "Geckno Publishes It" and pick a **Job**. The list comes from the platforms you connected in Geckno. A job that takes a text or a picture is in the list once for each. A line like `publish_as: draft` under a job is how it is set up there.

- **Where** asks for what the platform needs to find the place, such as the ID of a page.
- **The content** is one text, or the fields of your own content when Geckno has read them. A field that holds rich text takes Markdown: headings, lists, bold and links. For other jobs you give the fields as JSON, with the names from the platform's guide on [docs.geckno.com](https://docs.geckno.com).
- **A job that changes something** also asks for the content as it is now. Geckno checks it again right before publishing, and writes nothing if somebody changed it.
- **A job that sends, publishes or removes what is there**, such as a draft quote, asks only for the content as it is now. The reviewer sees that, and Geckno goes on only if it is still the same. If Geckno names a field the platform sets by itself, such as an ID, leave that one out. A mail that was sent cannot be called back.

If a publish failed, the workflow has gone on at Publish Failed. Somebody can still publish the item in Geckno after that, and this workflow does not hear about it. With the code `outcome_unknown` or `worker_lost` the change may be live, so look before you send it again.

### More than one picture

A picture can stand anywhere in the content. Name it by the field that holds the file, and the step uploads it:

- In **fields as JSON**, write `{ "upload_ref": "front" }` where the picture goes. A post with several pictures is `{ "caption": "Our week", "images": [{ "upload_ref": "front" }, { "upload_ref": "back" }] }`, for the jobs that take one, such as `instagram.carousel.create`.
- In **the fields of your own content**, a picture field takes the name of the field that holds the file. In a long text, put `![What it shows](front)` on a line of its own.

One item holds at most 20 pictures. The step uploads them itself, so it does not take a web address: download the file in an earlier step.

### Examples

Two workflows to import, in [`examples`](examples):

- [`simple-review.json`](examples/simple-review.json): a person checks a text.
- [`rewrite-after-reject.json`](examples/rewrite-after-reject.json): the AI gets the comment and writes a new version, until somebody accepts.

## Good to know

- **One item per run.** With more, the node stops before it sends anything. Put the step and every step after it in a workflow of its own. Call that with "Execute Sub-workflow", set to run once for each item, with "Wait for Sub-Workflow Completion" off. The steps after the review belong inside, because a workflow that waits for its sub-workflows goes on at the first answer and drops the rest.
- **Many files at once go slower.** A Geckno key may send ten requests at once and sixty an hour, unless Geckno raised that. A text is one request, a picture or file three, and a preview two more. The step waits for room, for about ten minutes, and then stops with the reason.
- **The answer can take about half a minute** to reach n8n after somebody decided.
- **If Geckno cannot reach your n8n, it tries again for about seven hours.** After that nothing wakes the workflow. Look the item up in Geckno and start the workflow again.
- **After Publish Failed, send somebody the `review_url`.** It opens the item in Geckno, where they can see why and publish it again.
- **Work Geckno does not take stops the step,** with the reason in Geckno's own words. With "On Error" set to Continue, it goes on at No Decision with the reason under `error`, never at Accepted.
- **"Always Output Data" has to be off.** With it on, n8n starts the steps after Accepted on a reject too, so the step refuses to send.
- **Retry On Fail is safe.** The same step in the same run never makes a second item. It does nothing while "On Error" is set to Continue: n8n then sees no error to retry.
- **The same content twice on one thread is refused** while the first is still open or was just rejected.
- **A newer attempt replaces an older one.** If another workflow sends to the same thread key, the older run keeps waiting.
- **A disabled Geckno step lets everything through at Accepted.** That is how n8n treats every disabled step, so disconnect it instead.
- **It is not a tool for AI agents.** An agent cannot wait for the answer, and would read "sent" as "approved".

## How it stays honest

Geckno's call to n8n says only that something changed. The node then asks Geckno itself, with a request signed with your key, and goes on only when the answer is about the very content this run sent. So a forged call cannot fake an accept.

The key secret is never sent. It signs each request with HMAC-SHA256. The node has no dependencies and talks to Geckno only.

## Develop

```bash
npm ci --ignore-scripts
npm run lint
npm test
```

`tests/contract-example.json` is the example from Geckno's own contract. A test signs it again and compares, so this copy of the signature cannot drift.

## Release

A version goes to npm from GitHub Actions, never from a laptop. Nothing goes out while `package.json` says `"private": true`.

1. In this repository, make an environment called `npm` and add yourself as a required reviewer.
2. For the first version only: make a granular npm token that may publish for the `@geckno` scope, and store it in that environment as `NPM_TOKEN`.
3. On `main`, take out `"private": true`, and "Not on npm yet" above.
4. Push a tag that is exactly the version, such as `0.1.0`, and approve the run.
5. After the first version: on npmjs.com, add this repository and `publish.yml`, with the environment `npm`, as the package's trusted publisher. Then delete the token in both places, and publish the next version within two days, or npm drops that setting.
6. Run `npx @n8n/scan-community-package @geckno/n8n-nodes-geckno`, and then submit the node to n8n.

## License

[MIT](LICENSE)
