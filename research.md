# Research

<!-- Fill every [bracket] yourself: what you saw, who your person is, and your own notes on the two sources
     after you have read them. The "existing solutions" and "why not the API" sections were drafted with AI
     (the brief allows AI for research); change anything that does not match what you found. Delete this comment. -->

## The problem, in 5 lines

1. On [day, date, time] I was on [lane / road], [area], Vijayawada, [how far from home or college].
2. [Shop name, exactly as on the board] has been there [how long], but on Google Maps [it does not show up / the pin is on the wrong block / it has an old name].
3. [Name], the [owner / staff role], [tried to add it to Google and stopped at ... / never tried because ...].
4. People who search for [what customers would type, e.g. "hardware shop near Benz Circle"] find [the neighbour that is listed] instead.
5. [What it costs them, in their words: phone calls asking for directions, customers lost to the listed shop, ...]

## My person

[Name], [role] at [shop], [lane]. [One line on why it is this person: they run the shop and decide what goes on the board.]

## Two existing solutions, and why they do not fit [name]

1. **Google's own sign-up (Google Business Profile, from Google Maps or business.google.com).** Free, and it is
   what actually puts the shop on Maps. But the forms are in English and say nothing until after he submits.
   A business name with extra keywords or the city in it ("Sri Sai Hardware Best Paints Vijayawada") breaks
   Google's name rules and can get the profile suspended. Verification often asks for a live video of the street,
   the board and the inside of the shop, and nobody tells him beforehand what that video has to show.
   [Add what [name] said about it.]
2. **A paid directory listing (for example Justdial).** It puts him in that directory, not on Google Maps, which is
   where his customers search. [Add what it costs or what he said about it, if he mentioned it.]

## Two sources I read

1. Google Business Profile Help, *Guidelines for representing your business on Google*:
   https://support.google.com/business/answer/3038177
   - [line 1, your words]
   - [line 2]
   - [line 3]
2. Google Business Profile Help, *Verify your business on Google*:
   https://support.google.com/business/answer/7107242
   - [line 1, your words]
   - [line 2]
   - [line 3]

## Why the tool does not use Google's API

Found while building the optional Google Business part (`gbp.js` and LaneMap's `/business` page; see `ai-chats/`):

- The Business Profile APIs answer with a quota of 0 requests per minute until Google approves the Cloud project,
  so nothing works until that approval comes.
- Even with access, Google decides verification. The API can only ask Google to send a code (text, call, email or
  postcard, whichever Google offers for that shop) and pass the code back.
- Google's category list only matches its own English names ("Hardware store"). A shopkeeper's words
  ("hardware, paints and pipes") find nothing until each word is tried on its own.
- The brief rules out tools built on API data. So the core tool, `shopmap.js`, reads only `data.csv` (what I saw on
  the lane) and `target_profile.csv` (what [name] told me), and prints text he can paste in himself.
