# ToyDeck

Control several JoyHub-protocol Bluetooth toys at once from your phone or PC: per-motor sliders with
On/Off, Start/Stop, patterns you draw or record live, heat and suction, battery level, and one big STOP.

**Open it:** https://blaze350454.github.io/toydeck/ in **Chrome** (Android, Windows, Mac, ChromeOS).
Web Bluetooth doesn't work in Safari/iPhone or Firefox.

## Install it like an app
- **Android:** open the link in Chrome → **Install app** at the top, or ⋮ menu → *Install app* / *Add to Home screen*.
- **PC:** open the link in Chrome → **Install app** (or the install icon in the address bar). It gets its own window and Start-menu entry.
- Updates arrive automatically the next time you open it with internet. It also opens offline.

## Quick start
1. Switch your toy on and tap **+ Add toy**, then pick it from Chrome's list. Repeat for each toy.
2. Open **Toy settings** on the card the first time and set it up (see below).
3. Choose **Manual** or **Pattern**, then tap the green **Start**. Tap the red **Stop** to pause.
4. **STOP ALL** (or the **Space** key on a PC) stops every toy: motors, suction and heat.
5. **↻ Restart app** (top bar) stops every toy, syncs with your other device (if Sync devices is on), loads the newest version of ToyDeck and reloads. Your saved toys reconnect by themselves; no need to close and reopen the app after an update.

## Each toy card
Toys you've added before open **minimized**: just the toy's picture, name and status. **Tap the card to open
its controls**, and tap the top of the card (picture and name) to minimize it again. A minimized toy that's
playing shows a green **Running** tag; **STOP ALL** still stops it. A toy you've just added opens full size.

**Full screen:** the square button at the right of each toy's card fills the whole screen with just that toy. Tap it
again (or press **Back** on the phone, or **Esc** on a PC) to put it back to its normal size. The full-screen view has
its own red **STOP ALL** button, because the All toys panel is hidden behind it.

Pictures are matched by the toy's Bluetooth name (currently Eudora, Faunus, Flamewing, Petalwish, Phantom, Pinhead, Punch, Rhythmic3, Ringstar, Rosella, Royaleye, Vibtrefoil, Viele and VividWings) and are stored inside the app, so they work offline; other toys show the ToyDeck icon.

The **J-** that every JoyHub toy name starts with is left off on screen (J-Phantom shows as **Phantom**). Chrome's own Bluetooth list still shows the full name.

| Control | What it does |
|---|---|
| **Manual / Pattern** | Choose how the toy is driven. Switching always starts **stopped**. |
| **Start / Stop** | The main switch for that toy. Stop keeps everything where it was; Start carries on. |
| **Motor sliders + On/Off** | Strength for each motor. On/Off mutes a motor without losing its slider position. Moving a slider switches that motor On. |
| **[ ] slider limits** | Each motor slider has a **[** at its left end and a **]** at its right. Drag them in to set the lowest and highest level that slider can reach (the part outside is greyed); the slider then can't go past them, so a slip can't overshoot while you play or record. While you hold a bracket a bubble shows **Min N%** / **Max N%**; holding the slider shows its level. **Press and hold** the **padlock** at the right end of the motor's row, after On/Off (orange = unlocked, green = locked), for about half a second to lock its limits (it fills up while you hold; the brackets then can't be moved, the slider still works); hold again to unlock. A quick tap does nothing, so brushing it by accident can't change it. Saved per motor and synced. They only limit this slider: patterns, groups and live recording use the full range up to max (your minimum power still applies to them). |
| **Same level for all motors** | One slider (and one On/Off) for every motor. Its [ ] set the limits for every motor. |
| **● Record** (Manual mode, between Manual/Pattern and Start) | Records your slider moves live as a pattern (each motor separately) until you tap **■ Stop rec**, then name and **Save** it. Recordings belong to that toy and appear in its Pattern list marked **●**. Recording starts the toy for you. |
| **Pattern** list | Built-in patterns, your drawn patterns (★) and this toy's recordings (●); your own are listed A–Z. **Shuffle** (last built-in) plays a random built-in pattern for 30 seconds, then another, over and over, never the same one twice in a row; the line under the list shows what it's playing and when it moves on. **Play on all** with Shuffle gives every toy the same pattern, switching together, and **Sync** joins toys already on Shuffle into one. In a group, every section on Shuffle plays the same pick. **Rename** (shown for your own patterns and recordings) changes the selected one's name. **Delete recording** removes a recording (tap twice). **Copy to…** (recordings only; your drawn ★ patterns are already on every toy) copies the selected recording to another toy or to **All other toys**. Each motor gets the part of the same kind: Vibe to Vibe, Thrust to Thrust, a 2nd Vibe to the 2nd Vibe (or the only one there is). A motor of a kind the recording doesn't have follows its first motor, and the message says so; turn it off under **Motors** if you don't want that. A name the other toy already has gets "(2)". |
| **Motors** (Pattern mode, toys with 2+ motors) | One button per motor (Vibe 1, Vibe 2, Thrust…). Tap to choose which motors the pattern drives: coloured = on, grey and struck through = off and still. Works for built-in patterns, your drawn ones and recordings. Remembered per toy and synced. |
| **Strength + On/Off** | How strong the pattern plays. Starts at 100% (a pattern's top step = full power). Off = toy goes quiet while the pattern keeps its place. |
| **Speed + On/Off** | How fast the pattern plays. Off = the pattern freezes on its current step and holds it. |
| **Offset motors** | When 2 or more motors are on under **Motors**, those motors take turns instead of moving together. |
| **Heat** | On/Off (only shown if you tick Heat in Toy settings). |
| **Suction** | Off / 1 / 2 / 3 … levels (only shown if you tick Suction in Toy settings). |
| **Battery 73%** | Next to the name, if the toy reports battery. Turns red below 20%. |
| **Connect / Disconnect** | Toys you've added are remembered and show up as cards; Connect brings one back in one tap. |

## Toy settings (per toy, remembered)
- **Controls this toy has:** tick what the toy can do: **Heat**, **Suction levels**, **Lights**, **Squeeze**, **Ripple**, **Squirt**. Each one ticked gets an On/Off button (Suction: level buttons) on the card and a row in the All toys panel. **Suction levels** sets how many level buttons appear (try lower if top levels feel the same).
  *Suction comes two ways. Some toys take suction **levels** (tick Suction levels). Others drive suction like a motor: give the toy a motor with Type **Suction** instead. **J-Rosella 2** is the second kind: Motors 1, Type Suction, Channel 1, **Min power 175** (lower and its pump pulses on and off instead of sucking steadily). Suction levels do nothing on it.*
  *Ripple is JoyHub's separate wiggle/ripple switch. If one of the toy's motors is what wiggles, set that motor's Type to Wiggle instead.*
- **Motors:** how many motors the toy has, **0 to 4**. Choose **0** for a toy with no motors (e.g. suction only): its card then shows just its other controls, and it never gets motor commands.
- **Motor type:** **Vibe**, **Thrust**, **Wiggle**, **Flipper** or **Suction** for each motor. Sliders are coloured by type: Vibe green, Thrust orange, Wiggle purple, Flipper cyan, Suction pink. A one-motor flipper toy: Motors 1, Type Flipper. Its slider is named after it, and the All toys panel uses it (below).
- **Motor channel:** which of the toy's 4 command positions each motor uses. If a motor slider does nothing, try another channel.
  *J-VividWings: 2 motors on channels 1 and 3.*
- **Minimum power:** one slider per motor, named after it (Vibe, Wiggle, Thrust…). Raise a motor's minimum if it stops or stutters at low levels while the toy's other motors keep going; 1% on that motor then starts from its minimum. Each has a padlock (orange = unlocked, green = locked; press and hold to change it) so a set minimum can't be moved by accident.
- **Forget this toy:** removes it and its recordings (tap twice).
- The grey line at the bottom shows what's being sent and received, which helps if something doesn't work.

## All toys panel
**On / Off** (next to STOP ALL): **Off** means this panel has no effect on any toy: no Override, no master level, no function switches, no Play on all. Every toy runs on its own settings. STOP ALL, Edit patterns, Sync devices, Back up and Restore still work. Remembered on this device.

Opens **minimized**, like the toy cards: tap **All toys** to open its controls, tap it again to minimize. **STOP ALL** sits at the top right of this panel and **always shows**, minimized or not. It also switches off heat, suction and every extra. If the master level is below 100%, the minimized panel shows an orange **Master 60%** tag.
- **Turn on by function:** one row per function your toys have, each with its own On/Off: motors (**Vibe 1**, **Vibe 2**, … **Thrust**, **Wiggle**, **Flipper**, **Suction**, with a level slider), **Heat**, **Lights**, **Squeeze**, **Ripple**, **Squirt**, and **Suction levels** (Off / level buttons).
  - Motor rows are numbered when any toy has more than one of that kind: **Vibe 1** = every toy's first vibe motor, **Vibe 2** = every toy's second, matching the names on the toy cards.
  - **On** sets that function on every *connected* toy that has it to the row's level and starts it. A stopped toy starts with only that function; its other motors stay off.
  - **Off** turns that function off on every toy. On a toy playing a **pattern**, those motors are switched off under **Motors** and the rest keep playing; if none are left, the toy stops.
  - **Override** (one button, at the top of the list) covers every motor on every toy. **On**: the row sliders set the levels, over the toys' own sliders; toy sliders show "All toys 80%" and are locked.
    **Off** (the default): each toy uses its own sliders (set them on each toy) and the row sliders hide. Your own levels come back exactly as you left them.
  - Moving a row's slider switches it on, like a toy's own slider. Override is remembered on this device.
  - Toys that aren't connected are never changed, so nothing starts by surprise when one connects.
- **Master level:** scales every toy at once.
- **Pattern for all → Play on all:** starts the chosen pattern on every toy. Choose **Manual (no pattern)** and tap **Set all to Manual** to put every toy back on its sliders (stopped), so you drive them yourself. **Sync** restarts all patterns together.
- **Edit patterns:** make your own patterns. They're shared by all toys and every group section (marked ★).
  - **Record it:** pick where it plays under **Play on** (All toys, a group, or one toy), tap **● Record**, then move
    **Level** and tap **On / Off** as you like. Those toys follow you live, full range up to max (their minimum power and
    the Master level still apply). **■ Stop** turns it into bars, one every 0.1 s, up to 5 minutes. Touch it up by drawing, name it, **Save pattern**.
    A recording always starts a new pattern, so it never overwrites one you saved. Closing the editor mid-recording throws
    it away; the toys go back to what they were doing.
  - **Draw it:** drag across the bars. Each bar is one step.
- **Connect saved toys:** reconnects every remembered toy it can.
- **Sync devices:** keeps your phone and PC the same automatically: toys and their setup, drawn patterns and recordings.
  It goes through your own **private** GitHub repo (`toydeck-sync`). A change on one device shows on the other within
  about 30 seconds (or straight away when you switch back to the app). A green dot on the button means sync is
  working, a red one means it isn't (open it to see why).
  - **Set up, once per device:** tap **Sync devices**, check the repo (`yourname/toydeck-sync`), paste your access
    token, tap **Save and sync**. GitHub shows a token only once, so the easy way is one token per device, made on
    that device (the same token on every device works too). It's kept only on that device.
  - **Getting the token (once):** github.com → Settings → Developer settings → Personal access tokens → Fine-grained
    tokens → Generate new token. Repository access: *Only select repositories* → `toydeck-sync`.
    Permissions: *Contents* → *Read and write*. If it expires, make a new one and paste it on each device.
  - **What doesn't sync:** anything about what a toy is doing right now (running, mode, levels of a connected toy,
    heat/suction/extras), plus Override and the panel's On/Off. Nothing from the other device changes a running toy; if
    you change a running toy's motors on the other device, it stops here and asks you to press Start.
  - Forgetting a toy on one device forgets it on the other too (unless it's connected there).
  - **Groups** sync too (their toys, names and every section's settings). Whether a group is running doesn't.
  - **Turn off on this device** stops syncing but keeps everything that's already here.
- **Back up / Restore:** saves your toys, patterns, recordings and groups to a file and loads them on another device.

## Groups
Tie toys together so their motors move as one. **Groups** sits between the All toys panel and your toy cards.

1. Tap **+ New group**. It opens, ready for toys.
2. Under **Toys in this group**, tap each toy to tie it in (tap again to take it out). A toy is in **one group at a time**:
   tapping a toy that's in another group moves it here.
3. The group gets one **section for each kind of motor** its toys have: **Vibe**, **Thrust**, **Wiggle**, **Flipper**,
   **Suction**. A section drives that kind of motor on **every** toy in the group (a toy with two vibe motors: both).
4. Each section has its own choice: **Manual (slider)** = a **Level** slider, or any pattern (built-in or one you drew) with
   its own **Strength** and **Speed**. **On / Off** switches just that section.
5. Tap the green **Start** at the top of the group. **Stop** stops the whole group.

- **All sections → Set all** puts every section on the same pattern (or back on their sliders). **Sync** restarts every
  section's pattern from the beginning, so they line up.
- On each toy in a group, the card says **In group …** and hides its own Manual/Pattern controls, because the group drives
  its motors. Heat, suction levels and the extras still work on the card. **Leave group** takes it out (stopped).
  A minimized card shows a blue **Group: …** tag.
- Groups use each toy's **minimum power**, and the full range up to max (the [ ] limits are only for the toy card's
  own sliders). A section's Strength starts at 100%. The **Master level**
  applies to groups too.
- **STOP ALL** (and Space) stops every group as well. The All toys panel's motor rows and **Play on all** leave toys in a
  group alone.
- **Rename** and **Delete group** are at the bottom of the group. Deleting a group leaves its toys on their own, stopped.
- Recordings aren't offered in a group, because a recording belongs to one toy.
- If a pattern a group (or a toy) is playing gets deleted, here or on your other device, that group or toy stops
  instead of carrying on at constant power.
- Two toys with the same name (two of one model) show as "Eudora" and "Eudora 2".
- If a toy in a running group loses Bluetooth, it stays in the group. ToyDeck tries a few times at once to get it
  back, then keeps trying quietly every 15 seconds for 3 minutes, and the toy joins in again as soon as it reconnects.

## Run in background
**Run in background: On** (in the All toys panel, on by default) keeps your toys going while you do something else: watch a
movie, use another app, lock the phone, or minimize ToyDeck on a PC. Patterns keep their speed.

- **On a phone**, while a toy is running, a **ToyDeck** media notification appears (it plays silence, so it makes no sound).
  It keeps Android from closing ToyDeck in the background, and its **Pause** button is **STOP ALL**, so you can stop
  everything from the notification shade or the lock screen without opening the app.
- If another app starts playing sound (a movie), that notification may pause. Your toys keep going; the next time you tap
  **Start**, it comes back.
- For the best chance of staying alive on Android: Settings → Apps → Chrome (or ToyDeck) → Battery → **Unrestricted**.
- **Off:** phones and tablets stop the toys when you leave ToyDeck (the old behaviour). Tap **Start** when you're back.
- Remembered on this device only.

## On a phone
- The screen stays on while toys are connected and ToyDeck is on screen. You can still lock it yourself.

## Troubleshooting
At the bottom of the page. Tick **Keep a troubleshooting log on this device** and ToyDeck writes down what happens: your taps and settings, every time a toy starts or stops and what made it, device sync and errors. The newest lines show in the box. With **Sync devices** on, the log is also saved to your private sync repo every few seconds (in its `debug` folder), so someone helping you can read it while it happens. **Copy log** copies it, **Clear log** empties it. No passwords or tokens go in it. Turn it off when you're done.

## Privacy
Everything stays on your device, unless you turn on **Sync devices**: then your toys' setup, patterns and recordings (and the troubleshooting log, if you turned it on) are also kept in your own private GitHub repo, and nowhere else. There are no ToyDeck accounts, no ToyDeck servers and no tracking. This site is just the app's files.
