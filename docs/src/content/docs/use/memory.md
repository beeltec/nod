---
title: Memory
description: What Nod remembers about you, where it learns it, and how to review, change or forget it in Settings.
sidebar:
  order: 6
---

Nod remembers lasting facts and preferences about you, so you don't have to repeat yourself.

You can see everything Nod remembers, where it learned it, and change or forget it in **Settings → Memory**.

## What Nod remembers

| Kind            | For example                                  |
| --------------- | -------------------------------------------- |
| **About you**   | Where you work, your city, your languages    |
| **Preferences** | Window seats, short replies, metric units    |
| **People**      | Who your manager is, your partner's birthday |
| **Routines**    | You review invoices on Mondays               |
| **Lessons**     | Never send invoices from your personal email |

## Where Nod learns from

Notes come only from your own messages and what you write or paste in **Settings → Memory**. Nod never takes a note from its own replies, web pages, emails or tool results. Text from the web gets in only if you paste it yourself, into a short message or **Settings → Memory**.

- **When you tell it.** Say "remember that I'm vegetarian" or state a lasting fact, and Nod saves it as a short note, such as **Diet: vegetarian**. When you ask it to remember something, it tells you briefly what it saved; a fact you mention in passing is saved without a reply about it. It can be something you said a little earlier: "remember that address" saves the address from your last few messages. Each note keeps a reference to its source message, and Nod is told to keep your names and numbers exactly as you wrote them. Messages longer than 4,000 characters can't be saved this way; add a shorter note yourself.
- **In the background.** About once an hour, Nod looks through your recent messages for what you said about your life: people, places, plans, things you bought, events with their dates and what you like. It skips messages with attachments, messages over 4,000 characters, and messages from requests you stopped or that failed at the model provider.

Background saves and facts you mention in passing are silent: Nod doesn't post a notice in chat. When your message only gives context, Nod reacts to it with an emoji instead of sending an acknowledgement. Only an explicit request to remember gets a short confirmation.

When you ask Nod to save a note or a skill, the memory model can continue while that request is active. A slow reply does not stop at 45 seconds. **Stop** cancels preparation and prevents a late reply from saving anything. The model service still has its own request limits.

## Skills Nod learns

After a task that took several steps or a workaround, Nod writes down how it did it: the steps on that site or app, the gotchas and what to check at the end. The next time the same job comes up, it follows its own skill instead of working it out again. When a site changes, Nod fixes the skill. Nod saves skills only while **Save new notes** is on, and not for a task you ask it not to remember.

Before a skill is saved, the memory model replaces names, addresses, contact details, order or account numbers, amounts and message content with placeholders. It's a model, so it can miss something; every skill is under **Skills** for you to check. Because Nod writes them from what it did and read, a web page can shape a skill. A skill never lets Nod act: sending, paying or deleting still goes through the [trust check](/trust/approvals/).

To add your own skill, open **Skills** and select **New skill**. Give it a name, a line that says when to use it, and the steps, up to 6,000 characters. Nod lists it with its own skills and reads it before a matching task. Nod can't change a skill you wrote. A skill can't hold card numbers, keys or links with a login, or take the name of a built-in guide or another skill.

To use a skill written for another agent, such as a `SKILL.md`, open **Skills**, select **Import** and paste its text. Nod shows the skill as it will keep it before anything is saved. It keeps the words as written. It leaves out commands meant to run, such as `bash` blocks and settings like `allowed-tools`, and lists what it left out. It notes tools Nod doesn't have and files that weren't added, and warns when the text reads like a hidden instruction. Select **Add skill** to keep it. Nod reads an added skill before a matching task, like its own skills, and it can't act on one without your OK. Nod can't change an added skill. If its text changes outside Nod, Nod stops using it and marks it **Needs your OK** until you open it and select **Use this skill**. You can keep up to 40 added skills, next to Nod's 40.

In the desktop app, **Import** also lists the skills it finds in `~/.claude/skills`, `~/.agents/skills` and `~/.codex/skills`. Select one to see the same preview, then **Add skill**. Its source is the file's path. Nod reads only the `SKILL.md` files it finds in those folders, and only when you open **Import**.

To update an added skill, import its new version with the same name: paste it, or pick it in the list, where a changed file shows **Changed since you added it**. Nod shows the lines that changed and the whole new text, and replaces the skill only when you select **Update skill**. Nod never updates an added skill on its own, and a skill added in the chat can't replace one.

You can also paste a skill in the chat, or send a link to a `SKILL.md` file or a GitHub folder that holds one, and ask Nod to add it. Nod shows a card with the whole skill, what it left out and any warning. Nothing is kept until you approve that card in the Nod app. Nod reads a link only when you sent it in that chat. A skill Nod wrote itself in the chat, such as a shorter version of a long one, shows as written by Nod.

Nod keeps up to 40 skills. When it needs room, the skill it used least recently moves to **Let go**. Skills you wrote or edited never move. Open a skill under **Let go** and select **Bring back** to use it again, or **Forget** to delete it. When memory reaches its size limit, the oldest entries in **Let go** drop off first. If memory is that full, a skill moved out to make room can drop off at once.

## How a memory grows

Something Nod picks up from one message is **Mentioned once**: Nod uses it, but as less certain. It becomes **Learned** when a second message repeats it.

Nod selects relevant facts for your current question and searches your earlier messages in the current conversation, so it can answer from the conversation itself, with the date you said it. It can use related concepts to find useful context, so advice can use a preference without the same words. These model steps can make mistakes and count toward usage. After you reset the conversation, the old one isn't searched.

```mermaid
stateDiagram-v2
  state "Mentioned once" as once
  state "Let go" as gone
  [*] --> once: heard once
  once --> Learned: said again
  once --> Confirmed: you confirm
  Learned --> Confirmed: you confirm or edit
  once --> gone: older guess, 60 days quiet
  Learned --> gone: replaced or expired
  Confirmed --> gone: replaced or expired
  gone --> Confirmed: you bring it back
```

Replaced and expired notes move to **Let go** instead of being deleted. You can also select **Archive note** in a note’s options menu to stop using it while keeping it available to restore. A plan or an older guess without fact details also moves there if Nod learned it automatically from only one message and it was not repeated for 60 days. Completed events and other notes with fact details stay until corrected or expired. When memory reaches its size limit, the oldest notes in **Let go** drop off first. To delete a note right away, select **Forget** or ask Nod to clear its memory.

## Sensitive topics

Nod doesn't learn about health, religion, politics, sexuality, gender identity, ethnicity, immigration status or criminal history unless you ask it to. To let Nod learn them, turn on **Include sensitive details** in **Settings → Memory**.

## Your writing style from Gmail

When you connect Gmail, Nod reads your own text from recent sent emails. If you connect email before choosing a model during setup, this waits until you finish setup with a model connected. Turning off memory saving prevents this learning. It removes quoted, forwarded and automated mail first. It saves only how you write, with no facts, names or quotes, as one **Preferences** note labelled **Learned from your sent email**. A newer version replaces the old one.

## Bring memory from another assistant

1. In **Settings → Memory**, select **Import**, then **Copy prompt**.
2. Paste the prompt into ChatGPT, Claude, Gemini or any other assistant, and copy its answer.
3. Paste the answer into Nod. Nod lists the notes it found under **About you**, **Preferences**, **People** and **Routines**.
4. Remove anything you don't want Nod to keep, then select **Import**.

![Import memory with the notes found in a pasted answer, grouped under About you and Preferences, above Back and Import 14 notes.](../../../assets/screens/memory-import.png)

Each note is saved as written and marked **Confirmed**. Nod skips notes you already have and lines that look like a password, code or card number.

Imported notes are like notes you add yourself: they help Nod understand you and never let it act.

## Review and change memory

Open **Settings → Memory**. The saving and sensitive-details switches sit above your notes. Filter by **All**, **Mentioned once**, **Learned**, **Confirmed**, **Let go** or **Skills**, or search.

Open **Details** on a note or skill to see its updated date and source. **View message** opens a note’s source in the current chat. **Back to Memory** restores the selected note, filters, search and open Details. A source from a reset conversation remains an excerpt instead of a link. Missing messages are marked unavailable. Skills show their original task as text.

Note and skill edits appear in the Settings save review. Save or discard them before selecting another memory item. Saving preserves any further edits you make while the request finishes.

| To                             | Do this                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------- |
| Fix a note                     | Select **Edit**                                                                       |
| Tell Nod a guess is right      | Open note options, then **Confirm note**                                              |
| Keep a note only for a while   | Open note options, then **Set end date**                                              |
| Stop using a note for now      | Open note options, then **Archive note**                                              |
| Remove a note for good         | Open note options, then **Forget note**                                               |
| Fix or remove a skill          | Open it under **Skills**, then **Edit** or **Forget**                                 |
| Restore an older note or skill | Open it under **Let go**, then **Bring back**                                         |
| Add something yourself         | Select **Add note**                                                                   |
| Add your own skill             | Under **Skills**, select **New skill**                                                |
| Add a skill from another agent | Under **Skills**, select **Import** and paste it, or paste it or its link in the chat |
| Bring notes from ChatGPT       | Select **Import**                                                                     |
| Download everything            | Select **Export** for a Markdown file                                                 |
| Stop saving new notes          | Turn off **Save new notes**                                                           |

You can also tell Nod in chat, for example "forget my old address" or "stop remembering things".

## Check memory from Telegram or WhatsApp

Send `/memory` (or `/context`) for a short summary written by your selected model. That model call counts toward usage. Telegram and the WhatsApp QR connection also receive the full export as a document. With the WhatsApp Cloud API, open Nod to get it.

## Memory is context, not permission

:::caution
A note helps Nod understand you. It never lets Nod act. Sending, paying or deleting still goes through the [trust check](/trust/approvals/), whatever memory says.
:::

While editing a note, press Command/Ctrl+Enter to save. Escape keeps unsaved edits open; use **Cancel** to discard them. A failed save keeps the draft available.

## Related resources

- [Chat with Nod](/use/chat/)
- [Telegram and WhatsApp](/use/channels/)
- [Your data and privacy](/trust/privacy/)
- [How memory works](/how-it-works/memory/)
