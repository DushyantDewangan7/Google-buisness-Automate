# Research

## The problem, in 5 lines

1. On [day, date] I was at a coaching centre on [lane / road], [area], Vijayawada, [how far from home or college].
   It belongs to Srinivas, my friend Sahil's father.
2. The centre has been running for [how long] and already appears on Google Maps, but nobody at the centre put it
   there and nobody there controls it: [the pin is on the wrong block / the name is wrong / the hours are wrong /
   it is marked as permanently closed].
3. Srinivas has tried [how many times] to claim and verify the profile and stopped at [verification / the name
   being rejected / the form]. Because nobody has claimed it, Google has no owner to tell when a review or a
   question comes in.
4. Meanwhile the reviews keep coming, [roughly how many a week], most of them around [results / admission season],
   and parents keep asking the same questions in the Q&A: fees, batch timings, which exams he prepares students
   for. He cannot reply as the owner, and other people have already answered some of them [example of a wrong
   answer, if there is one].
5. [What it costs him, in his words: parents who called to ask the timings, a family that came on a day the centre
   was shut, a bad review from [when] still unanswered during admissions.]

## My person

Srinivas, owner of the coaching centre on [lane]. He is the person because the centre is his: he sets the fees and
the batch timings, and as the owner he is the one who can claim the profile. He is my friend Sahil's father, and I
have been to the centre [how many] times.

He is not the only one. The owner of a hardware shop on [lane] is in the same position: [what they said, and
when]. A shop can post its opening hours and a coaching centre is told not to (source 1), but both owners are
locked out of their own listing for the same reason: an unverified profile cannot reply.

## Two existing solutions, and why they do not fit Srinivas

1. **Google's own sign-up and dashboard (Google Business Profile, free, from Google Maps or
   business.google.com).** It is the only thing that puts him on Google Maps and lets him answer as the owner, and
   it costs nothing. It fails him in two places.

   *Getting in:*
   - The naming rules that can get a profile suspended are on a separate help page, not on the form. If he types
     the centre's name followed by "IIT & NEET Academy Vijayawada", nothing tells him that service words are not
     allowed in the name. Google's own example: "Midas" is acceptable, "Midas Auto Service Experts" is not. A place
     name can be fine ("Holiday Inn Salem" is acceptable), so it is the exam names, the part he thinks matters most,
     that break the rule.
   - The categories are Google's own English list. What he says, "IIT foundation, intermediate, long-term batches",
     matches none of them. Google asks for the fewest categories that say what the business *is*, not what it
     offers, which is the opposite of how he describes the centre.
   - He cannot choose how he is verified. Google picks the method from the business type, public information,
     region and hours, and says it cannot be changed. A live video call means showing the street, the board, the
     classrooms and proof that he runs the centre. A postcard code usually arrives within 14 days, expires after
     30, and stops working if he edits the name, address or category while waiting. Google then reviews for up to
     5 business days. If it fails, the "Get verified" button comes back, and the only advice is to try again or try
     another method. That is where he stopped.

   *Keeping up, once he is in:*
   - Google tells businesses with varied schedules not to post opening hours, and names classes, and schools and
     universities. So the one thing parents search for is the one thing he is told to leave blank, and the question
     moves to the Q&A instead.
   - Anyone with a Google account can answer a question about his centre, and that answer shows on his own listing.
     A wrong fee, an old timing, or a rival pointing parents elsewhere all sit there until someone corrects them.
   - Until the profile is claimed nobody is told about new reviews or questions, so he finds out only when he
     happens to open Maps.
   - Even once he is verified, the dashboard shows him one review at a time, on a phone, between classes. There is
     no way to answer [number] of them in one sitting. Verification alone does not solve this half.
   - [Add what Srinivas said about it: which step he stopped at, and what he thought went wrong.]

2. **A paid directory listing (for example Justdial).** It puts him inside that directory's own app and website,
   not on Google Maps, where parents already search and where the reviews he is worried about already are. He would
   pay for a listing he does not own, which lasts only while he keeps paying, and it does nothing about the wrong
   pin, the missing timings or the unanswered reviews on his Google listing.
   - [Add what it costs, or what he said about it, if he mentioned it.]

## Two sources I read

1. Google Business Profile Help, *Guidelines for representing your business on Google*:
   https://support.google.com/business/answer/3038177
   - The name must be the one used on the storefront and nothing more. Taglines, service and product words, phone
     numbers, store codes and all-capital words are not permitted, and extra information in the name can get the
     profile suspended.
   - Use as few categories as possible from Google's list, ones that finish "this business IS a", not "this
     business HAS a". There should be only one profile per business location.
   - Businesses with varied hours, such as classes, and schools and universities, should not post regular hours.
2. Google Business Profile Help, *Verify your business on Google*:
   https://support.google.com/business/answer/7107242
   - Google decides the verification method, and the owner cannot change it. Which options appear (phone or text,
     email, live video call, postcard) depends on the business type, public information, region and hours.
   - If a business is eligible for video verification, Google recommends it over the other options.
   - Reviews take up to 5 business days. If verification fails, the "Get verified" button comes back; the advice
     is to try again or try another method.

## What the Google APIs do here, and the one step they cannot do

LaneMap's `/business` page and `gbp.js` call the Business Profile APIs directly: the Business Information API for
the listing, the Verifications API for getting verified, and the older v4 API for reviews and replies. Building
against them turned up the limit that decides the shape of the whole tool.

**The wall.** The call that posts an owner's reply, `accounts.locations.reviews.updateReply`, "is only valid if the
specified location is verified."
(https://developers.google.com/my-business/reference/rest/v4/accounts.locations.reviews/updateReply)
So every review feature waits on verification, and verification is the step the API cannot finish. The
Verifications API can request a postcard (`ADDRESS`), `EMAIL`, `PHONE_CALL` or `SMS` code, or `OFFLINE_VIDEO`; it
also lists `AUTO` and `TRUSTED_PARTNER`, but no live video call.
(https://developers.google.com/my-business/reference/verifications/rest/v1/VerificationMethod)
Even the video method only starts the request: someone still has to film the street, the board and the inside of
the centre. Google, not the owner, decides which method the centre gets. If it is video, Srinivas has to stand in
his own centre and do it himself.

**So the tool is built around that one step, not against it.** Before it, the tool does the checking: a name
checked against the naming rules, a category matched to Google's English list, the address and the pin. The one
human step gets a prepared shot list instead: what to film, and in what order. After it, the tool reads the
reviews and answers each one with the reply he wrote for its star rating, shown to him first, and posted once he
is verified.

**Other limits worth recording:**
- Access to these APIs is not automatic. A Cloud project at 0 requests per minute "has not yet been approved", and
  applying needs a website for the business and a Business Profile verified and active for 60+ days.
  (https://developers.google.com/my-business/content/prereqs)
- A posted reply can still be rejected: the Reviews API marks it `REJECTED` and names the policy it broke. So
  replies are shown to him before they are posted.
  (https://developers.google.com/my-business/reference/rest/v4/accounts.locations.reviews)
- The category list matches only Google's own English names. A phrase in his own words usually finds nothing
  until each word is tried on its own, which is what LaneMap does.

**The core tool stays API-free.** `shopmap.js` reads only `data.csv` (the data I collected myself) and
`target_profile.csv` (what Srinivas told me), and prints text he can paste in himself. The API work above lives in
the optional `gbp.js` and LaneMap part. See `ai-chats/`.
