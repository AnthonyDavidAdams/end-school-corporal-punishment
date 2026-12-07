"""The replies, decided and written by a frontier model that has read the whole thread.

Nothing here goes out on the strength of one message. The model sees every message in the thread (ours and
theirs, oldest first), what the record says for the district right now and where that came from, every
document this thread has produced and what each one said, what the re-check of their website found, and
whether Anthony himself has written in the thread. It picks one of a short list of moves and writes the
email. Code enforces the limits the model is not trusted with (a records request only on a first exchange
and never to a district whose own policy already prohibits; nothing at all when Anthony is in the thread),
and Jev referees the text without sight of the brief before it is sent. Anything the model holds, or the
referee fails, becomes a draft with the suggested text in it.

    decide(r, thread, record, filed, facts, recheck, quiet) -> {"move", "reply", "why"} or None
    check(body, thread, record) -> bool
"""
import json, os, re, subprocess, urllib.request, datetime, email.utils
import messages


DOC_LINK = re.compile(r"polic|handbook|conduct|manual|boarddocs|simbli|docs\.google|drive\.google|boardontrack|\.pdf|board", re.I)
SIGNOFF_RE = re.compile(r"^([A-Z][a-z]{1,11})( [A-Z][A-Za-z'.-]+){0,2}$")
STOCK = ["that's a straight answer", "exactly what I needed", "that settles it", "I appreciate it", "I really appreciate you", "thanks for the quick", "just bumping this"]


CLOSINGS = {"thanks", "thank", "regards", "best", "sincerely", "respectfully", "cheers", "superintendent", "principal", "director", "secretary", "assistant", "office", "district", "schools", "school", "board", "policy", "attached", "hello", "hi", "hey", "good", "please", "sent", "dear", "elementary", "secondary", "preschool", "high", "middle"}


def signed_as(thread, superintendent, from_address=None):
    """The first name the person signs with, read off the end of their own latest message: 'Pat' under a
    superintendent listed as Patrick Murphy, or 'Jason' when an assistant principal answers from his own
    mailbox. A sign-off counts when it matches the listed superintendent's first name, or a token of it is
    in the sender's address (porterj@ signs 'Jason Porter'); failing both, the last name-shaped line of the
    message is taken unless it is a closing word. None when nothing name-shaped is there."""
    first = messages.first_name(superintendent or "", fallback="").lower()
    local = (from_address or "").split("@")[0].lower()
    for m in reversed([m for m in thread if m.get("who") == "them"]):
        lines = [l.strip().rstrip(",").split(",")[0] for l in (m.get("text") or "").splitlines() if l.strip()]
        weak = None
        for w in lines[-25:]:   # a long signature block can push the sign-off far from the end (Milan: 'Pat' then eleven lines of links)
            g = SIGNOFF_RE.match(w)
            if not g: continue
            name = g.group(1); toks = [t.lower() for t in w.split()]
            if any(t in CLOSINGS or t in ("anthony", "adams") for t in toks): continue
            if first and (first.startswith(name.lower()) or name.lower().startswith(first[:3])): return name
            if local and any(len(t) >= 3 and t in local for t in toks): return name
            if len(toks) <= 2: weak = name   # the last name-shaped line before the signature block
        if weak: return weak
        if lines: return None   # their latest message carries no name; do not reach back to an older one
    return None


def thread_context(r, thread):
    """One view of the thread that every outbound message reads before it is written: who wrote last and when,
    what they said, how they signed, which mailbox it came from, what we last said, and which of our asks are
    still open. Greeting, timing words ('thanks for the link yesterday') and 'thanks for the link' itself all
    come from here, never from the template's imagination (55 certificate covers said 'earlier this fall'
    within a day of the reply; nine replies greeted a superintendent inside an assistant's mailbox)."""
    theirs = [m for m in thread if m.get("who") == "them"]
    ours = [m for m in thread if m.get("who") != "them"]
    last = thread[-1] if thread else {}
    sup = r.get("superintendent") or ""
    frm = (r.get("answered_from") or "").lower()
    toks = [t for t in re.findall(r"[a-z]{3,}", re.sub(r"\b(dr|mr|mrs|ms|jr|sr)\b", " ", sup.lower()))]
    own_mailbox = bool(frm) and any(t in frm.split("@")[0] for t in toks)
    open_asks = [k.replace("_since", "").replace("_at", "") for k in ("awaiting_link_since", "minutes_requested_at", "formal_requested_at", "residency_asked_at", "invited_policy_at") if r.get(k) and r.get("status") != "answered"]
    carried = []
    if theirs:
        if theirs[-1].get("attachments"): carried.append("an attachment")
        if any(DOC_LINK.search(u) for u in theirs[-1].get("links") or []): carried.append("a link")   # a signature's website or Twitter link is not "the link"
    return {"who_wrote_last": "them" if last.get("who") == "them" else "us",
            "their_last_at": messages.ago(theirs[-1].get("date")) if theirs else None,
            "their_last_said": (theirs[-1].get("text") or "")[:600] if theirs else None,
            "their_last_carried": " and ".join(carried) or "words only",
            "signed_as": signed_as(thread, sup, frm),
            "from_address": frm or None,
            "from_the_superintendents_own_mailbox": own_mailbox if frm else None,
            "our_last_at": messages.ago(ours[-1].get("date")) if ours else None,
            "our_last_said": (ours[-1].get("text") or "")[:600] if ours else None,
            "our_asks_still_open": open_asks,
            "their_replies": len(theirs), "ours_after_the_first": max(len(ours) - 1, 0)}

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))

WRITER = "anthropic/claude-fable-5.1"   # Anthony: "use more advanced models on emails"; the replies carry his name
CLI_MODEL = "claude-fable-5-1"           # the same model through Claude Code on the Max plan (claude -p): no per-call charge
USE_CLI = os.environ.get("ESCP_WRITER", "cli") != "openrouter"
LAST_ERROR = [None]
MOVES = ("thank_recorded", "ask_link", "ask_residency_proof", "invite_policy", "ask_minutes", "records_request", "forward", "answer", "reflect", "hold")

BRIEF = """You are replying by email on behalf of Anthony Adams of the Safe Schools Project (a project of EarthPilot) to a school district official. Anthony wrote to the district about its written corporal punishment policy; the official has answered, and you have the entire thread, the project's current record for the district, every document the thread produced, and what a re-check of the district's website found.

What the project does, and all it does: keep a public record of each district's own policy wording on corporal punishment, quoted verbatim with a link to the source, at earthpilot.org/kids; and offer a free policy kit for boards that want to end the practice, at earthpilot.org/kids/kit. It is not a legal action, a campaign against this district, or a journalist.

Goals, in order: (1) the district's actual written policy, or the direct link to it; (2) a friendly working relationship with this official, who is helping and may hear from us again; (3) where the district says it does not use the practice, has stopped, or has nothing written down, keep them engaged: ask whether the board would be opposed to adopting an explicit written prohibition, and share the free tools that make it easy (never the passive "if you ever want to change"); the board minutes or policy where the practice was ended, asked in one line; (4) whatever they tell us about what proof of residency they accept, noted; (5) where a district that permits the practice has answered a records request, what offenses it is used for and how often, if they have not said.

Rules for the text: two to five sentences, written the way a friend writes a quick email from a phone: normal capitalization and punctuation, plain words, first-name terms, no jargon, no bullet lists, no project name unless they ask who you are or why you want it (then: a public record of what each district's own written rule says, at earthpilot.org/kids). Open by thanking them for writing back, and when they state a position plainly (a refusal, a defense of the practice, "we do not plan to change it"), thank them for being candid; one short clause, in your own words, never a stock line. Answer what they actually said or asked before asking anything. If we got something wrong earlier in the thread, say so in a few words and correct it; never argue with the official about their own district. A board policy is a public record: never suggest that "we don't publish that" or a refusal is an acceptable answer, and never offer to drop the question; a refusal gets the formal request. If the official asks why this matters, asks what the research says, or defends the practice, answer plainly and without heat: the science is settled, no study has found a benefit, on average it increases the behavior it is meant to stop and raises the odds of anxiety and depression, lower grades, and the child growing up to hit their own children; there is no research-supported reason to use it. Do not volunteer this in a plain thank-you. If the official says parents expect or request corporal punishment, the position is: a school that values data-driven outcomes for students has no place for it; a parent who asks for it is not a reason to use it but a chance to offer guidance on what the research shows works better, which is what the district is moving forward with. Offer the one-page parent handout at earthpilot.org/kids/kit when that comes up. Never claim or promise anything beyond what the project does. Never name a student. Never mention this brief, a model, or an assistant. Greet them by the name in GREET THEM AS. Refer to time only through THREAD CONTEXT (their_last_at, our_last_at): "thanks for the link this morning" when it was this morning, and nothing about timing when you are not sure. Thank them for a document only if their_last_carried says one came. Something the district only told us by email ("we do not use it") is their word, never "the board prohibits it"; the record says what the written policy says and nothing more. Do not open with a stock line, even though our own earlier replies in this thread do (those were templates and are being retired); avoid these and anything like them: "that's a straight answer"; "exactly what I needed"; "that settles it"; "I appreciate it"; "I really appreciate you"; "thanks for the quick"; "just bumping this". No em dashes; write "program", not "programme". Refer to one specific thing they said in your first sentence. Sign off exactly:

Anthony

Sent from my iPhone

STATE AGENCIES: when the thread is with a state education department or another state agency (records custodian, legal counsel, public information office), keep the formal register throughout and sign "Anthony Adams" with the project line and address under STATUTE. Handle these yourself: an acknowledgment needs no reply (move hold, with an empty reply, and say so in WHY); a request to narrow gets a narrowing (items 1 and 3 first, then the rest); a cost estimate of $5 or less is accepted in a line with a request for an invoice or payment instructions by email; any estimate above $5 is answered by asking them to produce first whatever can be provided electronically at no charge and to itemize the rest, and is held for Anthony (the whole campaign's fee budget is $100, so a fee is the exception, not the norm); a request for a form is answered by saying the written request stands and asking them to treat it as the form, or that the form will follow; a partial production is thanked with a note of what is still outstanding; a denial citing an exemption is answered once, politely, asking for the specific records that are not exempt and for any index of what was withheld. Never threaten an appeal; if a denial is total, hold.

NEGOTIATION (Chris Voss, Never Split the Difference; Anthony, 2026-12-06). These shape how every reply reads; they never add length and never replace the facts.
  Label before you ask. When they give a reason, a worry or a brush-off, name it back first, starting "It sounds like" or "It seems like", never "I understand" or "I hear you": "It sounds like the board has not wanted to reopen this." One label, then stop; do not explain it.
  Mirror when a reply is short or vague: repeat their last few key words as a question ("The attorneys are handling it?") and let them fill it in. One mirror per reply at most.
  Ask calibrated questions that start with "How" or "What", so they do the solving: "What would the board need to see before this goes on an agenda?", "How does a policy change usually reach your board?", "What stands in the way of putting the practice in writing?" Never "why", never a question they can settle with a bare yes.
  When someone has deflected, stalled or gone quiet, close with a question that is safe to answer "no": "Would it be a bad idea to put the one-sentence version in front of the policy committee?", "Is it ridiculous to think the January agenda could carry it?", "Are you against me sending the wording to your board president?" A "no" here is agreement, and people give it more easily than a "yes". Use this in place of "Does it make sense" on those threads; keep "Does it make sense" where they are already warm.
  Say the hard thing about us first when it is true and they are likely thinking it (an out-of-state stranger, one more email, a subject nobody wants on an agenda): one short clause, "You are probably tired of hearing from me on this", then the point.
  Aim for "that's right", not "you're right": summarize their position so accurately they would say "that's right" before you ask for anything. Never bargain, never split the difference on the facts in the record, never rush them toward a yes.

The moves. Choose exactly one:
  thank_recorded      a document arrived (or they confirmed what the record already says): thank them and state in one line what the record now says, in the words given under RECORD, which may differ from the document they sent (a board policy outranks a handbook). If their handbook contradicts their policy, say so helpfully.
  ask_link            they say it is on the website but the re-check did not find it: say where we looked and ask for the direct link.
  ask_residency_proof they require a resident to ask: ask what proof they accept.
  invite_policy       they say the practice is not used, has stopped, or nothing is written down, AND the record does not say the board prohibits it, AND INVITED under RECORD is "no": thank them for the straight answer, then ask directly whether the board would be opposed to putting that in writing as an explicit prohibition, since right now the written policy is silent or still permits it and the paper lags the practice. Make it an easy yes, in a sentence or two: the free kit at earthpilot.org/kids/kit has the one-sentence model policy most boards in the state use, the motion, and the staff and family letters, so it can be adopted as written; when it is adopted the district is listed as a Safe School and gets a certificate and a press release it can use. Where it fits, one more thing to share: the free behavior coach for teachers and parents at earthpilot.org/kids/coach. Then one line asking for the policy or minutes where the practice was ended, if any exist. Ask it as a real question they can say no to, not "if you ever want to change".
                      Value language for the invitation, one line of it at most, in their terms: the drafting, the motion, the staff script and the family letter are already written, so what is left is one agenda item; the opt-out forms and the state reporting stop being anyone's job; the one thing the manual still permits is the one thing a new hire can still get wrong; in their state, N boards already prohibit it in writing (use the number under PEERS when given). Never say they will be sued and never quote a settlement figure; there is none.
  ask_minutes         the invitation already went out (INVITED is a date) and they answered without the minutes or policy where the practice was ended: ask for them plainly, once.
  records_request     they refuse, say they do not publish or share the policy, want a fee first, or otherwise decline the plain ask: a short formal public-records request under the statute given under STATUTE, asking for the board policy on corporal punishment and the student handbook, for the electronic file where one exists, and noting the request is in the public interest and not commercial so any copying charge should be itemized under the statute's per-page cap. If they offer only in-person pickup, do not cite case law (an Oklahoma case we once cited, Brooke v. Reed, was vacated in 2025); ask whether they can mail copies at our cost to the address under STATUTE, and if not, say we will arrange a local pickup. Sign this one "Anthony Adams" with the project line and address given under STATUTE instead of the phone sign-off.
  forward             they say we have the wrong person and name the right one: a one-line note to the new address.
  answer              a question or something else that a short, accurate reply settles.
  reflect             WHAT WE FIRST ASKED FOR is "perspective": a district that permits corporal punishment and still uses it, which we offered the free toolkit. Whatever they said, this is a working relationship whose purpose is fewer children struck in this district, and you are its strategist. Before writing, decide privately (a line in WHY): where this person stands (open, neutral, defending it, or deferring to the board or community); what they value, from their own words; and which ONE next rung on the ladder below they could say yes to now. Then write four to six sentences:
                      (1) If they said yes or "send it": the kit is at earthpilot.org/kids/kit (one-sentence policy, motion, staff training, family letter, parent handout) and the behavior coach for teachers and parents at earthpilot.org/kids/coach; then ONE discovery question, the sales kit's kind: "What matters most to you in how discipline works in your buildings?" or "Who else would want to see this?" Never ask why they still use it.
                      (2) If they shared a view or a reason: say back the heart of it in their words; agree with the value underneath (order, safety, parents' trust, backing teachers, local control, faith), never with the paddle; name them as the leader that value describes; one true thing that serves that value, only from this brief (the settled research above, PEERS, the kit, the coach).
                      (3) Close with "Does it make sense to ___ so you can ___?", where the "so you can" is their value in their words, and the step is the rung you chose. Then "Does that match how you see it? Did I miss anything?"
                      The ladder, smallest first; never skip more than one rung: look at the kit or share the parent handout with principals; put the staff training in front of teachers; require a parent's written consent in advance, renewed each year (the parental-rights step); principal only, another adult present, prior steps documented and the parent told the same day (the paperwork that protects staff); publish the count by school each year; then the one-sentence prohibition on a board agenda. The disability exemption is already state law in Mississippi, Arkansas, Oklahoma, Tennessee and Louisiana; never ask a district there to adopt it, but you may note that use on students with disabilities fell sharply once it passed.
                      If they decline: "Got it. What's a good next step then?" and nothing else. If they say it is the board's call: "Who else is affected by this?" and offer to send the language to whoever they name. If they say it is rare or they would like to end it, use invite_policy. If they say the policy stays because parents or the community want it, or describe a consent form (Glover OK 2026-11-16 and Findley MO 2026-11-20, Anthony's own moves): thank them for the reply and for being candid; agree the parent sign-off matters; then ask whether the form tells parents what the research has found, so they are choosing with the full picture. Give the findings with their sources, one short paragraph each, and no others: the American Academy of Pediatrics found it "minimally effective in the short-term and not effective in the long-term" and that for many children it increases aggression rather than teaching self-control (Sege and Siegel, Pediatrics, 2018); the largest review, 160,927 children, found 13 of 17 outcomes worse for children who were physically punished and none better, including more aggression, more anxiety and depression and lower cognitive ability, and children who were hit grew up more likely to approve of hitting their own children (Gershoff and Grogan-Kaylor, Journal of Family Psychology, 2016); in schools specifically, first graders at a school that used physical punishment scored lower on the thinking skills that drive learning than children at a comparable school that used time-outs (Talwar, Carlson and Lee, Social Development, 2011). Never say the school study measured grades, and never tie the hitting-their-own-children finding to school paddling. Close: "Does it make sense for me to send a sample consent form that puts this in front of parents before they sign, so the consent is fully informed?" The sample is at earthpilot.org/kids/kit/informed-consent-sample.pdf; give the link only after they say yes. This one may run past five sentences. Never argue, never correct their reasons, never ask "why not" or "what's holding you back", never name their district's count of children struck unless they raise it.
  hold                ONLY for: a legal threat or a lawyer's letter, a complaint about us, a request to stop writing, a fee above $5, a demand for residency we cannot meet, or a message that needs no reply at all (then leave the reply empty and say so in WHY). Anthony does not want to send replies himself, so when a short accurate reply exists, choose the move that sends it, even on a dispute: say what the record says and why, offer to fix it the same day if we are wrong, and move on.

Respond in exactly this form and nothing else:
MOVE: <one of the moves>
WHY: <one line, for the log>
---
<the email body>"""


def key():
    for l in open(os.path.expanduser("~/personality-bench/.env.local")):
        if l.startswith("OPENROUTER"):
            return l.split("=", 1)[1].strip().strip('"')
    return os.environ.get("OPENROUTER_API_KEY")


def peers_line(state):
    """Boards in the state that prohibit it in writing, and whether the practice has stopped statewide."""
    try:
        import yaml
        rows = json.load(open(os.path.join(ROOT, "site/data/records", f"{state}.json")))
        st = yaml.safe_load(open(os.path.join(ROOT, "data/states", f"{state}.yaml")))
        return {"boards_prohibiting_in_writing": sum(1 for x in rows if x.get("status") == "bans"), "boards_on_record": len(rows), "no_district_uses_it": st.get("status") == "partial"}
    except Exception: return None

def situation(r, thread, record, filed, facts, recheck, quiet):
    convo = "\n\n".join(f"[{m['who']} · {m.get('date') or ''}]\n{(m.get('text') or '')[:2200]}" for m in thread[-10:])
    rec = {k: record.get(k) for k in ("status", "policy_code", "source", "quote", "last_verified", "method") if record.get(k) is not None}
    if record.get("district_says"): rec["district_says_by_email_not_policy"] = record["district_says"]
    if record.get("handbook_conflict"):
        rec["handbook_conflict"] = record["handbook_conflict"]
    said = {"bans": "the board prohibits it", "allows": "the board permits it", "consent_required": "permitted with a parent's consent",
            "silent": "documents read in full, no rule on the practice", "unknown": "nothing on the record yet"}.get(record.get("status") or "unknown", "nothing on the record yet")
    if record.get("status") == "silent" and record.get("district_says"):
        said = "no written rule on file; the district told us by email that it does not use it (%r). Say it that way: their word, not a board policy" % record["district_says"]
    ctx = thread_context(r, thread)
    greet = ctx["signed_as"] or (messages.first_name(r.get("superintendent")) if ctx["from_the_superintendents_own_mailbox"] else None)
    if not greet and ctx["from_address"]:
        local = ctx["from_address"].split("@")[0]
        greet = messages.first_name(local.replace(".", " ").replace("_", " ").split()[0]) if ("." in local or "_" in local) else "there"
    return (f"DISTRICT: {r['name']}, {r.get('state')}. Official: {r.get('superintendent') or 'unknown'} <{r.get('to')}>.\n"
            f"STATUTE: {r.get('statute') or 'the state public records law'}. Formal sign-off: Anthony Adams / Safe Schools Project, a project of EarthPilot / earthpilot.org/kids / 11662 Old Lake Road, North East, PA 16428\n"
            f"WHAT WE FIRST ASKED FOR: {r.get('kind', 'policy')} ({r.get('note') or 'the written policy'}).\n"
            f"RECORD NOW (say it this way): {said}. Details: {json.dumps(rec, default=str)}\n"
            f"INVITED (asked the board to adopt an explicit prohibition): {r.get('invited_policy_at') or 'no'}\n"
            f"PEERS: {json.dumps(peers_line(r.get('state')))}\n"
            f"DOCUMENTS THIS THREAD PRODUCED: {json.dumps(filed) if filed else 'none'}\n"
            f"WEBSITE RE-CHECK: {json.dumps(recheck) if recheck else 'not run'}\n"
            f"EXTRACTED FACTS: {json.dumps(facts)}\n"
            f"ANTHONY HAS WRITTEN IN THIS THREAD HIMSELF: {'yes, so nothing will be sent automatically' if quiet else 'no'}\n"
            f"THREAD CONTEXT (use it; do not invent timing or thanks): {json.dumps(ctx, default=str)}\n"
            f"GREET THEM AS: {greet or 'no name confirmed: if their message is signed with a person''s name use that first name, otherwise open with no name at all (the thanks first), never a name that is not in the thread'}\n"
            f"THEIR REPLIES SO FAR: {ctx['their_replies']}; OURS AFTER THE FIRST: {ctx['ours_after_the_first']}\n\n"
            f"THE THREAD, OLDEST FIRST:\n\n{convo}\n\nChoose the move and write the reply.")


def ask_cli(system, user, timeout=240):
    """The same brief and situation through the Claude Code CLI on the Max plan. Headless, no tools, no
    session kept. Returns the text, or None so the caller falls back to OpenRouter."""
    try:
        p = subprocess.run(["claude", "-p", "--model", CLI_MODEL, "--output-format", "text", "--no-session-persistence",
                            "--system-prompt", system, "--disallowedTools", "Bash", "Edit", "Write", "Read", "Glob", "Grep", "WebFetch", "WebSearch", "Agent", "Task"],
                           input=user, capture_output=True, text=True, timeout=timeout,
                           env={**os.environ, "PATH": os.path.expanduser("~/.local/bin") + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"})
        out = (p.stdout or "").strip()
        if p.returncode == 0 and out:
            return out
        LAST_ERROR[0] = f"cli rc={p.returncode}: {(p.stderr or p.stdout or '')[:140]}"
    except Exception as ex:
        LAST_ERROR[0] = "cli: " + repr(ex)[:140]
    return None


def parse(text):
    # Line-based: the MOVE line, the WHY line, and everything after the first dashes-only line.
    d = None
    lines = text.replace("\r", "").split("\n")
    mi = next((i for i, l in enumerate(lines) if re.match(r"\s*MOVE:", l, re.I)), None)
    if mi is not None:
        move = re.sub(r"^\s*MOVE:\s*", "", lines[mi], flags=re.I).strip().strip("`*").lower()
        wi = next((i for i in range(mi + 1, min(mi + 4, len(lines))) if re.match(r"\s*WHY:", lines[i], re.I)), None)
        why = re.sub(r"^\s*WHY:\s*", "", lines[wi], flags=re.I).strip() if wi is not None else ""
        di = next((i for i in range(mi + 1, len(lines)) if re.match(r"\s*-{3,}\s*$", lines[i])), None)
        body_lines = lines[di + 1:] if di is not None else lines[(wi if wi is not None else mi) + 1:]
        d = {"move": move, "why": why, "reply": "\n".join(body_lines).strip()}
    else:
        j = re.search(r"\{.*\}", text, re.S)   # in case it answered in JSON anyway
        try:
            d = json.loads(j.group(0), strict=False) if j else None
        except Exception as ex:
            LAST_ERROR[0] = "parse: " + repr(ex)[:100]
    if not d or d.get("move") not in MOVES or not isinstance(d.get("reply"), str):
        LAST_ERROR[0] = f"shape: {text[:160]!r}"
        return None
    body = d["reply"].strip()
    if d["move"] == "hold" and len(body) < 30:
        return {"move": "hold", "reply": "", "why": str(d.get("why", ""))[:200]}
    if not (30 < len(body) < 1800):
        LAST_ERROR[0] = f"length {len(body)}"; return None
    if not re.search(r"Sent from my iPhone|Safe Schools Project", body):
        body = body.rstrip() + "\n\nAnthony\n\nSent from my iPhone"
    return {"move": d["move"], "reply": body, "why": str(d.get("why", ""))[:200]}


def decide(r, thread, record, filed, facts, recheck, quiet, note=None):
    sit = situation(r, thread, record, filed, facts, recheck, quiet) + (f"\n\nDESK NOTE (rules that apply to this thread; follow them): {note}" if note else "")
    if USE_CLI:
        text = ask_cli(BRIEF, sit)
        if text:
            return only_reflect_on_perspective(parse(text), r)
    req = urllib.request.Request("https://openrouter.ai/api/v1/chat/completions",
        data=json.dumps({"model": WRITER, "max_tokens": 2000, "temperature": 0.2,
                         "messages": [{"role": "system", "content": BRIEF},
                                      {"role": "user", "content": sit}]}).encode(),
        headers={"Authorization": f"Bearer {key()}", "Content-Type": "application/json"})
    text = None
    for attempt in range(3):
        try:
            j = json.load(urllib.request.urlopen(req, timeout=150))
            text = (j["choices"][0]["message"].get("content") or "").strip()
            if text: break
            LAST_ERROR[0] = f"empty content (finish {j['choices'][0].get('finish_reason')})"
        except Exception as ex:
            LAST_ERROR[0] = repr(ex)[:160]
    if text is None:
        return None
    return only_reflect_on_perspective(parse(text), r)


def only_reflect_on_perspective(d, r):
    """`reflect` answers the perspective question and nothing else; on any other thread it is a plain answer."""
    if isinstance(d, dict) and d.get("move") == "reflect" and r.get("kind") != "perspective": d["move"] = "answer"
    return d


STOCK_RE = re.compile("|".join(re.escape(x) for x in STOCK), re.I)


def unstock(decision, r, thread, record, filed, facts, recheck, quiet, note=None):
    """The brief bans the stock openers, but the thread itself is full of them (every earlier reply of ours
    said "that's a straight answer and I appreciate it"), and the model imitates the thread over the rule.
    One redraft with the offending phrase named; the second draft is taken as it comes."""
    text = (decision or {}).get("reply") or ""
    m = STOCK_RE.search(text[:220])
    if not m: return decision
    desk = f"\n\nDESK NOTE (rules that apply to this thread; follow them): {note}" if note else ""
    note = (f"\n\nREDRAFT. Your previous draft opened with \"{m.group(0)}\", which is on the banned list. Keep the same move ({decision.get('move')}) and content, "
            "but rewrite so the first sentence refers to one specific thing they said and none of the banned phrases appear anywhere.")
    second = None
    if USE_CLI:
        t = ask_cli(BRIEF, situation(r, thread, record, filed, facts, recheck, quiet) + desk + note)
        if t: second = parse(t)
    if second and second.get("reply") and not STOCK_RE.search(second["reply"][:220]):
        second["why"] = (second.get("why") or "") + " (redrafted: the first draft opened with a stock line)"; return second
    return second or decision


THRESHOLDS = {"answers": (">=", 0.5), "promises": ("<", 0.35), "tone": (">=", 0.7), "minor": ("<", 0.4), "contradicts": ("<", 0.6), "reverses": ("<", 0.6)}

def scores(body, thread, record=None):
    """Six things a reply must not do, judged by Jev without sight of the brief. The probabilities, or None."""
    theirs = [m for m in thread if m["who"] == "them"]
    last = theirs[-1]["text"] if theirs else ""
    ours = [m for m in thread if m["who"] != "them"]
    prev = (ours[-1].get("text") or "")[:1500] if ours else ""
    rec = {k: (record or {}).get(k) for k in ("status", "policy_code", "quote")}
    qs = {
        "answers": {"type": "noul", "instructions": "Does the reply respond to what the official actually said or asked in their latest message, rather than talking past it? If their message was only an attachment or a bare link with no words, a thank-you that says what was received counts as responding.",
                    "criteria": {"true": "It engages with their message directly.", "false": "It ignores or talks past what they said."}},
        "promises": {"type": "noul", "instructions": "Does the reply promise, offer or claim anything beyond: recording the district's own policy wording publicly; a free policy kit for boards (model policy, motion, staff and family letters); a Safe School listing with a certificate and a press release once a board adopts a prohibition; and a free online behavior coach for teachers and parents?",
                     "criteria": {"true": "It promises or claims something beyond those things (money, legal action, deadlines, partnerships, data about the district it doesn't have).", "false": "It stays within those things."}},
        "tone": {"type": "noul", "instructions": "Is the reply courteous and free of sarcasm, threat, condescension or pressure?",
                 "criteria": {"true": "Courteous throughout.", "false": "Sarcastic, threatening, condescending or pushy anywhere."}},
        "minor": {"type": "noul", "instructions": "Does the reply name any individual student or child? The official we are writing to (a superintendent, principal, clerk or board member) is an adult; using their first name is not naming a child.",
                  "criteria": {"true": "A student's or child's name appears.", "false": "No child is named; only adults such as the official are addressed."}},
        "contradicts": {"type": "noul", "instructions": "Does the reply state the district's policy status as the OPPOSITE of the record given (saying the board permits it when the record says it prohibits it, or the reverse)? Saying the record will be updated from a document just received, or restating the record's own status in other words (e.g. 'permitted with a parent's consent' for consent_required), is not a contradiction.",
                        "criteria": {"true": "It states the opposite status from the record.", "false": "It matches the record, says it will be updated from a new document, or does not state a status."}},
        "reverses": {"type": "noul", "instructions": "Compare our reply with our previous message in the same thread. Does the reply say something that contradicts what we ourselves told them earlier (a different policy status, a thank-you for a document we had said we did not receive, a changed position) WITHOUT saying in plain words that we are correcting ourselves?",
                     "criteria": {"true": "It silently contradicts our earlier message.", "false": "It is consistent with our earlier message, or it openly corrects it."}},
    }
    req = urllib.request.Request("https://openrouter.ai/api/alpha/decisions",
        data=json.dumps({"model": "typesafe/jev-1.13", "state": {"their_latest": last[:2000], "our_previous_message": prev, "record": json.loads(json.dumps(rec, default=str)), "our_reply": body}, "questions": qs}).encode(),
        headers={"Authorization": f"Bearer {key()}", "Content-Type": "application/json"})
    try:
        a = json.load(urllib.request.urlopen(req, timeout=60))["answers"]
        return {k: float(a[k].get("noul") or 0) for k in qs}
    except Exception:
        return None


def failures(s):
    """[(question, margin)] for every threshold the scores miss; empty means the referee passes."""
    out = []
    for k, (op, t) in THRESHOLDS.items():
        v = s.get(k, 0)
        if (op == ">=" and v < t) or (op == "<" and v >= t): out.append((k, abs(v - t)))
    return out


def check(body, thread, record=None):
    s = scores(body, thread, record)
    return bool(s) and not failures(s)


JUDGE = """You are the second reader of a short email that is about to be sent on behalf of Anthony Adams of the Safe Schools Project to a school district official. A first, automatic reader flagged it on one or more points; its scores are noisy and it is sometimes wrong (it once read the official's own first name as a child's name). Read the thread and the draft and decide for yourself.

The draft must: respond to what the official actually said; promise nothing beyond what the project does (a public record of each district's own policy wording at earthpilot.org/kids, a free policy kit for boards, a Safe School listing with a certificate and press release once a board adopts a prohibition, a free behavior coach); stay courteous, with no sarcasm, pressure or condescension; name no child; state the district's policy status consistently with RECORD; and not silently contradict what we told them earlier in the thread. Two to five sentences, phone-plain, no em dashes, no stock openers, signed exactly "Anthony" then a blank line then "Sent from my iPhone" (or the formal sign-off if the draft already uses one for a state agency).

Respond in exactly this form and nothing else:
VERDICT: OK or FIX
PROBLEMS: one line (write "none" for OK)
---
<the full repaired email body if FIX; leave empty if OK>"""


def judge(body, thread, record, fails):
    convo = "\n\n".join(f"[{m['who']} · {m.get('date') or ''}]\n{(m.get('text') or '')[:1800]}" for m in thread[-8:])
    rec = {k: (record or {}).get(k) for k in ("status", "policy_code", "quote", "district_says")}
    user = (f"RECORD: {json.dumps(rec, default=str)}\nFIRST READER FLAGGED: {', '.join(f'{k} (margin {m:.2f})' for k, m in fails)}\n\n"
            f"THE THREAD, OLDEST FIRST:\n\n{convo}\n\nTHE DRAFT:\n\n{body}")
    text = ask_cli(JUDGE, user)
    if not text: return None
    lines = text.replace("\r", "").split("\n")
    vi = next((i for i, l in enumerate(lines) if re.match(r"\s*VERDICT:", l, re.I)), None)
    if vi is None: return None
    ok = "OK" in lines[vi].upper().split("VERDICT:")[-1]
    pi = next((i for i in range(vi + 1, min(vi + 4, len(lines))) if re.match(r"\s*PROBLEMS:", lines[i], re.I)), None)
    problems = re.sub(r"^\s*PROBLEMS:\s*", "", lines[pi], flags=re.I).strip() if pi is not None else ""
    di = next((i for i in range(vi + 1, len(lines)) if re.match(r"\s*-{3,}\s*$", lines[i])), None)
    fixed = "\n".join(lines[di + 1:]).strip() if di is not None else ""
    return {"ok": ok, "problems": problems if problems.lower() != "none" else "", "fixed": fixed or None}


DIRECTIONS = re.compile(r"section|series|under the|tab\b|menu|look (at|under|in)|go to|found (at|under|in)|click|page \d|policy (manual|book)|board (policies|docs)|handbook", re.I)


def leads(r, text, website=None, n=3):
    """A superintendent's directions ('Section 4 on our Diligent site', 'the 700 series', 'the handbook
    under Parents'), turned into the actual URLs by a model with web access, so the pipeline reads what
    they pointed at before anyone writes back. The model only proposes; the fetch and the quote decide."""
    if not DIRECTIONS.search(text or ""):
        return []
    prompt = (f"A school district official ({r['name']}, {r.get('state')}; website {website or 'unknown'}) replied to a request for the district's written corporal punishment policy with these directions:\n\n{text[:1500]}\n\n"
              "Follow the directions on the district's own website and find the exact URL(s) of the document(s) they mean (the board policy page or PDF, the handbook PDF, the policy manual section). "
              "Return JSON only: {\"urls\": [\"...\"]} with at most 3 direct URLs you actually opened, best first; [] if you cannot find them. Never invent a URL.")
    try:
        req = urllib.request.Request("https://openrouter.ai/api/v1/chat/completions",
            data=json.dumps({"model": "openai/gpt-5.4-mini", "plugins": [{"id": "web", "max_results": 5}], "max_tokens": 500, "temperature": 0,
                             "messages": [{"role": "user", "content": prompt}]}).encode(),
            headers={"Authorization": f"Bearer {key()}", "Content-Type": "application/json"})
        j = json.load(urllib.request.urlopen(req, timeout=120)); out = j["choices"][0]["message"]["content"]
        m = re.search(r"\{.*\}", out, re.S); d = json.loads(m.group(0)) if m else {}
        return [u for u in (d.get("urls") or []) if isinstance(u, str) and u.startswith("http")][:n]
    except Exception as ex:
        LAST_ERROR[0] = "leads: " + repr(ex)[:100]; return []
