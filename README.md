# Rhizal
A lightweight, AI-free chatbot for people whose Signal threads get too big and unweildly.

## Core Features
### Message Routing
Is a Signal thread getting too big an unweildly? Break it up into multiple, smaller conversations. If you invite Rhizal to these conversations, it will let you relay messages between them using hashtags. 

Say you are preparing for an event, and you have one thread focused on planning and one focused on promotion. Someone in the planning group could write "Curious if #promotion knows how many people we're expecting", and the message would be relayed. Someone in promotion could then respond "#planning we're expecting about 500 as of now."

### Onboarding
In addition to relaying messages, people can message a community's Rhizal bot directly. When they do, it will onboard them, letting them know about the community and collecting information that could be useful to organizers.

### Announcements
Once a Rhizal bot is set up, organizers can use it to make announcements to everyone who has onboarded.

Members can reply STOP at any time to stop getting announcements, and START to get them again.

### Admin panel
An optional web panel lets organizers review and edit scripts, look up and message members, and send or schedule announcements. Sign-in is a one-time code from the bot over Signal; see "Admin panel" below.

### Event Registration
Organizers can send out event invitations via Rhizal, and community members can RSVP with a simple yes or no.

## Security
Rhizal is a being optimized for security but is still in early development. Not all security features have been implemented, and the codebase has not received the necessary review to be considered secure. At this stage, it should be used for light experimentation only. Rhizal retains data in the following ways:

* If the message is part of a one-on-one conversation with Rhizal (e.g. while a community member is onboarding or registering for an event) it is logged so that organizers can see it. If someone messages Rhizal directly their phone number is also logged so that Rhizal can respond. Implementers of Rhizal can easily swap out where this data is logged to meet their security requirements.
* If a message is part of a group thread that Rhizal has been invited into it ignores the message unless it includes a hashtag for another group, in which case it routes the message and then forgets it. No information is collected about who is in the group or how frequently they communicate.

Messages are sent and received via bbernhard/signal-cli-rest-api, which implements signal-cli to interact with the Signal network. They are then transmitted via a Docker network to Rhizal. Logged messages and associated data are stored in Hasura for now, though this can be easily swapped for any graphQL interface via environment variables.

How the default deployment limits what is kept and who can reach it:

* signal-cli's message send log (which would otherwise keep the text of every sent message for a day) is turned off in `signal-cli/config.json`, and signal-cli does not save attachments, stories, avatars or stickers.
* The Rhizal app runs from a built image as an unprivileged user. It cannot read the repo checkout, `.env`, or signal-cli's data directory, which holds the bot's Signal identity keys.
* Each container receives only the secrets it needs, and container logs are rotated (3 files of 10 MB each).
* The role groups Rhizal creates at setup use disappearing messages (one week by default; see `role_group_disappearing_seconds` below). Groups created before this change keep their old setting; turn disappearing messages on in Signal for each of them.
* Permissions are re-checked against role-group membership on every join/leave and every 15 minutes.

### Deploying

The included GitHub Action deploys on every push to `main`. Before relying on it:

1. Protect `main` (Settings → Branches): require a reviewed pull request and block force pushes, since a merge is a deploy.
2. Add a `DROPLET_HOST_KEY` secret containing the output of `ssh-keyscan -t ed25519 <droplet ip>`, checked against the key shown in the droplet console, so deploys only ever talk to your server.
3. Optionally deploy as a non-root user: create a user that owns `~/rhizal` and is in the `docker` group, put its name in a `DROPLET_USER` secret, and limit the deploy key in that user's `~/.ssh/authorized_keys` with `restrict,command="..."` so the key can only run the deploy. Membership in the `docker` group is equivalent to root, so the key restriction is what actually limits it.


## Admin panel

The panel is off until you turn it on. When it's on, organizers sign in by sending `#login` to the bot in a direct message; the bot replies with a 6-digit code that works once, for 10 minutes. Each area of the panel follows a permission members already have from their Signal role group:

| Area | Needs | What it does |
| --- | --- | --- |
| Members | `onboarding` (read-only with `announcement`) | List and search members, see who is stuck in onboarding, edit names and locations, send one member a message, restart onboarding |
| Scripts | `scripts` | Edit messages and logic, check a draft for broken steps and patterns, try it in a test chat, publish with version history, roll back, import and export YAML |
| Announcements | `announcement` | Choose an audience, type the recipient count to confirm, send now or schedule, watch progress, stop part way |
| Audit log | `announcement` or `scripts` | Every sign-in, profile view, edit, message, publish and announcement; roles; active sessions |

Erasing a member's data needs `announcement`. Members never see the panel, and the panel never shows phone numbers or Signal IDs. Messages sent from the panel arrive as "Message from Dana: ...", and replies keep going to greeters in Signal: the panel stores no conversation text.

### Turning it on

1. Point a DNS name (for example `panel.yourgroup.org`) at the server, and open ports 80 and 443.
2. Add to `.env` on the server (generate each key with `openssl rand -hex 32`):
   ```
   COMPOSE_FILE=docker-compose.yml:docker-compose.panel.yml
   PANEL_DOMAIN=panel.yourgroup.org
   PANEL_JWT_KEY=...
   PANEL_INTERNAL_TOKEN=...
   ```
3. Add `scripts` to the access levels that should edit scripts in `scripts_config/community_config.yml` (the default gives it to `admins`), then run `yarn script-sync`.
4. Run `yarn migrate`, then `docker compose up -d`. Caddy gets an HTTPS certificate on first start.

### How it limits access

* The panel runs as its own container with no Hasura admin secret and no Signal keys. It reaches Hasura with two-minute tokens for two narrow roles: `panel_auth` (sign-in codes and sessions) and `panel` (one member, one community, chosen columns; no phone numbers or message text). Anything that sends over Signal goes through the bot's internal API, which only the panel can call.
* Anyone holding `PANEL_JWT_KEY` can mint Hasura tokens, so treat it like the admin secret: it lives only in `.env` and in the panel and Hasura containers.
* Sign-in codes and session tokens are stored only as hashes. Five wrong codes from one address pause sign-in for 15 minutes. Each sign-in is announced to the member over Signal, and `#logout` ends every session.
* Sessions last 12 hours and end after 30 minutes idle. Permissions are re-read on every request, so leaving a role group ends access at once.
* The audit log is append-only in the database. It records who did what to which record, never message text.

`yarn migrate` (run by the deploy workflow on every deploy) creates the panel's tables and reloads Hasura's permissions. It is safe to run more than once.

## Getting Started

To install a local instance of Rhizal you will need to:

1. Clone this repo locally with `git clone https://github.com/davidgljay/rhizal.git`
2. Find a phone number that can receive text messages to set up your Signal account. This number will need to be able to receive one text message and must not otherwise be associated with a Signal account (as other Signal communications could be disrupted or become confusing if mixed with Rhizal.)
3. Modify `/scripts_config/community_config.yml` to reflect information about your community, the phone number you will be using and your desired Signal username.
4. Modify the scripts in `/scripts_config` to meet your goals (see below). This step can also be done later.
5. Copy `sample.env` to `.env` and replace every `CHANGE_ME` value.
6. Create signal-cli's data folder, owned by the user signal-cli runs as: `mkdir -p config/signal && sudo chown -R 1000:1000 config/signal`.
7. Run `npm run rhizal-init` or `yarn rhizal-init` and follow the instructions.

If you run into problems, you can use `npm run wipe-db` and `npm run rhizal-init` to try again.

## Updating community_config.yml

Community_config.yml is laid out as follows:

```
community:
  bot_phone: "+10123456789" // The phone number that Rhyzal will use to register with Signal
  name: "Rhizal" // The name of your community (will appear in group names)
  description: "Rhizal is a lightweight chatbot for community organizing on Signal." //The description that will appear attached to your signal profile.
  signal_username: "rhizal_local" // Your preferred username on Signal (will probably have a number appended.)
  signal_profile_name: "Rhizal Local" // Your preferred Signal profile name
  role_group_disappearing_seconds: 604800 // Optional. Disappearing-message timer for the role groups created at setup (default one week; 0 keeps messages forever)
  access_levels: // A list of groups which will be created to manage access to Rhizal. They can be named arbitrarily.
    - admins: // This will create an "admins" group with the following permissions
      - announcement // Can make announcements to all Rhizal members with #announcement
      - group_comms // Can use hashtags to communicate between groups
    - delegates:
      - group_comms
    - greeters:
      - onboarding // Will be forwarded onboarding messages as new members join.
```

## Updating Scripts

Scripts are written in yaml, you can update them at any time with `npm run script-sync`

### The Basics

Scripts are broken into steps. Each step has two components, `send` and `on_receive`

`send` consists of an array of messages that will be sent in sequence. These messages can include variables, like `name` that refer to a user's name. More on these later.

A send component may look like this:

```
0:
  send:
    - "This is a test script."
    - "{{name}} how are you doing?"
```

`on_receive` components take actions when a message is received. The only required action is `step`, which triggers the next step of a script. A basic script may look like this.

```
0:
  send:
    - "How are you today?"
  on_receive:
    - step: 1
1:
  send:
    - "Thanks for letting me know!"
  on_receive:
    - step: "done"
```

This script will send a single message, wait for the user to respond, then say "Thanks for letting me know!" and complete. note that script completion should always be marked with `step: "done"`

### Advanced Configuration

Many other commands can be run on `on_receive`. Here's a complete list:

| Command              | Description                                                                                                 |
|----------------------|-------------------------------------------------------------------------------------------------------------|
| `set_variable`       | Stores a variable about the user that can be incorporated into messages later.                              |
| `set_group_variable` | Sets a variable about the group that the conversation is taking place in.                                   |
| `set_message_type`   | Tags the message when it is saved for easier retrieval later (e.g. saving messages as being tied to onboarding.) |
| `send_to_admins`     | Forwards the messages to admins with a preamble.                                                            |
| `if/then/else`       | Can be used to create conditional logic.                                                                    |

Here's an example of a more advanced script:

```
0:
    send:
        - "Thanks for inviting me to join! This is the Rhizal script. I'll completely ignore everything said in this group unless it contains a hashtag."
        - "If it does I'll route it to another group, then forget it."
        - "For example, writing a message with #leadership would route to the leadership group."
        - "To get you set up, what hashtag should others use to message this group? (e.g. #coolkids)"
        - "You can always change this in the future by writing #name."
    on_receive:
        if: "regex(message, /#\\w+/)"
        then:
            - set_group_variable:
                variable: "hashtag"
                value: "regex(message, /#\\w+/)"
            - send_to_admins:
                preamble: "A new group has been created with hashtag:"
            - step: 1
        else:
            - step: 2
```

This script tests the message against a regex to see if it includes a hashtag. If it does, then it sets a group variable based on that hashtag and messages admins about it. Otherwise it redirects to a separate step. Note that becuase the original message is being forwarded we don't need to include the hashtag in this preamble, but we could with `{{hashtag}}` if we wanted to.




