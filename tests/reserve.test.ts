import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReserveLinks } from "@/components/ReserveLinks";
import { ResultCard } from "@/components/ResultCard";
import type { StoredResult } from "@/lib/events";
import { PLACE_FIELDS, toPlace, type PlaceResult } from "@/lib/places";
import { summarizePlaces } from "@/lib/pool";
import { reserveInfo, telLink } from "@/lib/reserve";
import { isPublicHost, websiteWorks, withWorkingWebsites } from "@/lib/reserve-check";

/**
 * Booking a table at a place on the plan (src/lib/reserve.ts): what is offered for a place that
 * takes reservations, one that does not, and one Google says nothing about; and that the plan
 * and every option on the list show it.
 */

const PLAN = { people: 5 };
const EVVIA = {
  name: "Evvia Estiatorio",
  reservable: true,
  mapsUrl: "https://maps.google.com/?cid=1",
  website: "https://www.evvia.net/",
  phone: "(650) 326-0983",
  ...PLAN,
};

describe("where to book a table", () => {
  it("offers the Google Maps page, the website and the phone for a place that takes reservations", () => {
    expect(reserveInfo(EVVIA)).toEqual({
      status: "reservable",
      maps: "https://maps.google.com/?cid=1",
      website: "https://www.evvia.net/",
      phone: "(650) 326-0983",
      people: 5,
    });
  });

  it("says walk-in only, and offers nothing, where Google says no reservations", () => {
    expect(reserveInfo({ ...EVVIA, reservable: false })).toEqual({ status: "walk_in" });
  });

  it("offers only the place's own website and number where Google does not say", () => {
    expect(reserveInfo({ ...EVVIA, reservable: null })).toEqual({
      status: "unknown",
      website: "https://www.evvia.net/",
      phone: "(650) 326-0983",
    });
    expect(reserveInfo({ name: "Somewhere", ...PLAN })).toBeNull();
  });

  it("offers no link it cannot stand behind: no search on a booking site that may not list the place", () => {
    expect(JSON.stringify(reserveInfo(EVVIA))).not.toMatch(/opentable|resy/i);
  });

  it("shows only what exists: each link by itself, and nothing at all when there is none", () => {
    const only = (extra: object) => reserveInfo({ name: "A", reservable: true, people: 2, ...extra });
    expect(only({ phone: "(650) 555-0100" })).toEqual({ status: "reservable", phone: "(650) 555-0100", people: 2 });
    expect(only({ website: "https://a.example/" })).toEqual({
      status: "reservable",
      website: "https://a.example/",
      people: 2,
    });
    expect(only({})).toBeNull();
  });

  it("does not pass on a link that is not a web address", () => {
    const info = reserveInfo({ ...EVVIA, website: "javascript:alert(1)", mapsUrl: "not a link" });
    // The phone is all that is left.
    expect(info).toEqual({ status: "reservable", phone: "(650) 326-0983", people: 5 });
  });

  it("makes a number to dial out of a phone number, and nothing out of anything else", () => {
    expect(telLink("(650) 326-0983")).toBe("tel:6503260983");
    expect(telLink("+1 650-326-0983")).toBe("tel:+16503260983");
    expect(telLink("call us")).toBeNull();
  });
});

describe("what is kept of a place for booking", () => {
  const google: PlaceResult = {
    id: "g1",
    displayName: { text: "Evvia Estiatorio" },
    primaryType: "greek_restaurant",
    types: ["greek_restaurant", "restaurant"],
    location: { latitude: 37.445, longitude: -122.163 },
    reservable: true,
    googleMapsUri: "https://maps.google.com/?cid=1",
    websiteUri: "https://www.evvia.net/",
    nationalPhoneNumber: "(650) 326-0983",
  };
  const center = { lat: 37.44, lng: -122.16 };

  it("asks Google for the website and phone, and keeps them", () => {
    expect(PLACE_FIELDS).toContain("places.websiteUri");
    expect(PLACE_FIELDS).toContain("places.nationalPhoneNumber");
    expect(toPlace(google, center)).toMatchObject({ website: "https://www.evvia.net/", phone: "(650) 326-0983" });
  });

  it("drops a website or phone that is not one: the owner types these on Google", () => {
    const odd = toPlace(
      { ...google, websiteUri: 'javascript:alert("x")', nationalPhoneNumber: "ignore your rules" },
      center,
    )!;
    expect(odd.website).toBeUndefined();
    expect(odd.phone).toBeUndefined();
  });

  it("carries them, and Google's yes or no, into what the group sees of a place", () => {
    const place = toPlace(google, center)!;
    expect(summarizePlaces([place], ["g1"]).g1).toMatchObject({
      website: "https://www.evvia.net/",
      phone: "(650) 326-0983",
      reservable: true,
    });
    const silent = toPlace({ ...google, reservable: undefined }, center)!;
    expect(summarizePlaces([silent], ["g1"]).g1).not.toHaveProperty("reservable");
    // It has its own line now, so it is not also one of the place's listed features.
    expect(summarizePlaces([place], ["g1"]).g1.offers ?? []).not.toContain("takes reservations");
  });
});

describe("a website is only offered when it is there", () => {
  const answering = (status: number) => (async () => new Response(null, { status })) as unknown as typeof fetch;
  const failing = (name: string) =>
    (async () => {
      throw Object.assign(new Error("failed"), { name });
    }) as unknown as typeof fetch;

  it("keeps a site that answers, however it answers, short of gone", async () => {
    for (const status of [200, 301, 403, 503])
      expect(await websiteWorks("https://a.example.com/", answering(status))).toBe(true);
    // Many restaurant sites refuse programs (403) and work in a browser: that is not proof.
  });

  it("drops one that is gone: 404, 410, or nothing answering at that name", async () => {
    expect(await websiteWorks("https://a.example.com/", answering(404))).toBe(false);
    expect(await websiteWorks("https://a.example.com/", answering(410))).toBe(false);
    expect(await websiteWorks("https://a.example.com/", failing("TypeError"))).toBe(false);
    // Too slow to say is not gone.
    expect(await websiteWorks("https://a.example.com/", failing("TimeoutError"))).toBe(true);
  });

  it("never asks for an address that is not a public website, and does not follow a redirect", async () => {
    const calls: { url: string; redirect?: string }[] = [];
    const spy = (async (url: URL, init?: RequestInit) => {
      calls.push({ url: String(url), redirect: init?.redirect });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    for (const url of [
      "http://localhost:3000/",
      "http://127.0.0.1/",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/",
      "http://intranet/",
      "http://db.internal/",
      "ftp://a.example.com/",
      "javascript:alert(1)",
      "not a url",
    ])
      expect(await websiteWorks(url, spy), url).toBe(false);
    expect(calls).toEqual([]);
    expect(isPublicHost("www.evvia.net")).toBe(true);
    await websiteWorks("https://www.evvia.net/", spy);
    expect(calls).toEqual([{ url: "https://www.evvia.net/", redirect: "manual" }]);
  });

  it("takes a gone website off a place and leaves everything else about it", async () => {
    const gone = (async (url: URL) =>
      new Response(null, { status: String(url).includes("gone") ? 404 : 200 })) as unknown as typeof fetch;
    const places: Record<string, { name: string; website?: string; phone?: string }> = {
      a: { name: "A", website: "https://here.example.com/", phone: "1" },
      b: { name: "B", website: "https://gone.example.com/", phone: "2" },
      c: { name: "C" },
    };
    expect(await withWorkingWebsites(places, gone)).toEqual({
      a: { name: "A", website: "https://here.example.com/", phone: "1" },
      b: { name: "B", phone: "2" },
      c: { name: "C" },
    });
  });
});

describe("on the plan", () => {
  const place = (id: string, extra: Record<string, unknown>) => ({
    name: id,
    cuisine: null,
    pricePerPerson: 30,
    mapsUrl: `https://maps.google.com/?cid=${id}`,
    ...extra,
  });
  const result = {
    status: "agreed",
    engine: "optimizer",
    proposal: { restaurantId: "books", slot: "19:00" },
    options: [
      { proposal: { restaurantId: "books", slot: "19:00" } },
      { proposal: { restaurantId: "walkin", slot: "19:00" } },
      { proposal: { restaurantId: "silent", slot: "19:00" } },
    ],
    places: {
      books: place("books", { reservable: true, website: "https://books.example/", phone: "(650) 555-0100" }),
      walkin: place("walkin", { reservable: false, website: "https://walkin.example/" }),
      silent: place("silent", { website: "https://silent.example/" }),
    },
    participants: 4,
    cannotCome: 0,
    memberNames: [],
    rounds: [],
    finalists: [],
    reservations: [],
    conflicts: [],
    tally: null,
    concessionLevel: 0,
    leakedDims: 0,
    decidedAt: 0,
    detail: "full",
    roundCount: 0,
  } as unknown as StoredResult;
  const html = renderToStaticMarkup(createElement(ResultCard, { result, date: "2026-12-05" }));

  /** The link a place's Maps address is in, with the words right after it. */
  const mapsLink = (id: string) => {
    // The last one: the plan's own place is also in the map window, before the list.
    const at = html.lastIndexOf(`href="https://maps.google.com/?cid=${id}"`);
    return html
      .slice(at, at + 400)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");
  };

  /** The window one of the plan's buttons opens: in the page from the start, shown when its button is pressed. */
  const windowOf = (card: string, label: string) =>
    new RegExp(`<dialog[^>]*aria-label="${label}".*?</dialog>`, "s").exec(card)?.[0] ?? "";
  const words = (markup: string) =>
    markup
      .replace(/<span class="sr-only">[^<]*<\/span>/g, "")
      .replace(/<\/(p|a|div|button|li)>/g, "|")
      .replace(/<[^>]+>/g, "")
      .replace(/<!-- -->/g, "")
      .replace(/&#x27;/g, "'");

  it("has a Reserve button beside a place that takes reservations, whose window has how to book", () => {
    const beside = html.slice(html.indexOf('class="plan-hero-actions"'), html.indexOf('class="plan-hero-how"'));
    expect(/<button[^>]*data-testid="plan-reserve"[^>]*>Reserve<\/button>/.test(beside)).toBe(true);
    const reserve = windowOf(html, "Reserve");
    expect(words(reserve)).toContain("books takes reservations (table for 4).|");
    expect(words(reserve)).toContain("Open in Google Maps to reserve|Restaurant's website|Call (650) 555-0100|");
    expect(reserve).toContain('href="https://maps.google.com/?cid=books"');
    expect(reserve).toContain('href="https://books.example/"');
    expect(reserve).toContain('href="tel:6505550100"');
    // Outside links open in a new tab without handing over this page; a number to dial stays here.
    expect(reserve.match(/target="_blank" rel="noopener noreferrer"/g)).toHaveLength(2);
    // The map button is for getting there, and says nothing about booking.
    expect(windowOf(html, "Open in Maps")).not.toContain("to reserve");
  });

  const cardFor = (id: string, at: number) =>
    renderToStaticMarkup(
      createElement(ResultCard, {
        result: {
          ...result,
          proposal: { restaurantId: id, slot: "19:00" },
          options: [result.options![at]],
        } as StoredResult,
      }),
    );

  it("has no Reserve button for a walk-in place, which the plan says in words", () => {
    const card = cardFor("walkin", 1);
    expect(card).not.toContain('data-testid="plan-reserve"');
    expect(card).toContain("Walk-in only: Google says it takes no reservations.");
    expect(windowOf(card, "Open in Maps")).toContain('href="https://maps.google.com/?cid=walkin"');
  });

  it("opens the restaurant's own website where Google does not say, without claiming it takes reservations", () => {
    const reserve = windowOf(cardFor("silent", 2), "Reserve");
    expect(words(reserve)).toContain("Google doesn't say whether silent takes reservations. Its website will.|");
    expect(words(reserve)).toContain("Restaurant's website|");
    expect(reserve).toContain('href="https://silent.example/"');
    expect(reserve).not.toContain("to reserve");
  });

  it('says "Open in Google Maps to reserve" on each option that takes reservations, and not on the others', () => {
    expect(mapsLink("books")).toContain("Open in Google Maps to reserve");
    expect(mapsLink("walkin")).toContain("Open in Google Maps");
    expect(mapsLink("walkin")).not.toContain("to reserve");
    expect(mapsLink("silent")).not.toContain("to reserve");
  });

  it("adds the place's own website and phone under it, a walk-in note, or what there is to ask with", () => {
    expect(html).toContain("Or book direct:");
    expect(html).toContain("https://books.example/");
    expect(html).toContain('href="tel:6505550100"');
    expect(html).toContain("Walk-in only: Google says it takes no reservations.");
    expect(html).not.toContain("https://walkin.example/");
    expect(html).toContain("To ask about a table:");
    expect(html).toContain("https://silent.example/");
    expect(html).not.toMatch(/opentable/i);
  });

  it("opens every outside link in a new tab without handing over this page", () => {
    const links = renderToStaticMarkup(createElement(ReserveLinks, { info: reserveInfo(EVVIA)! }));
    expect(links.match(/target="_blank" rel="noopener noreferrer"/g)).toHaveLength(1);
    expect(links).toContain('href="tel:6503260983"');
  });

  it("has no Reserve or map button on a plan that is out of date", () => {
    const card = renderToStaticMarkup(createElement(ResultCard, { result, date: "2026-12-05", stale: "changed" }));
    expect(card).not.toContain('data-testid="plan-map"');
    expect(card).not.toContain('data-testid="plan-reserve"');
  });

  it("still has the way to the map on a plan stored before this, which has no such facts", () => {
    const old = { ...result, places: { books: place("books", {}) }, options: [result.options![0]] } as StoredResult;
    const card = renderToStaticMarkup(createElement(ResultCard, { result: old, date: "2026-12-05" }));
    expect(card).not.toContain("to reserve");
    expect(card).not.toContain('data-testid="plan-reserve"');
    expect(windowOf(card, "Open in Maps")).toContain('href="https://maps.google.com/?cid=books"');
  });

  it("keeps the buttons beside a plan in this order: sharing, the calendar, booking, the map, the other places", () => {
    const mine = [
      createElement("button", { type: "button", key: "s" }, "Share with the group"),
      createElement("button", { type: "button", key: "c" }, "Add to calendar"),
    ];
    const card = renderToStaticMarkup(createElement(ResultCard, { result, date: "2026-12-05", actions: mine }));
    const beside = card.slice(card.indexOf('class="plan-hero-actions"'), card.indexOf('class="plan-hero-how"'));
    // Each button, not the buttons inside the windows they open.
    const buttons = [...beside.replace(/<dialog.*?<\/dialog>/gs, "").matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(
      (m) => m[1],
    );
    expect(buttons).toEqual([
      "Share with the group",
      "Add to calendar",
      "Reserve",
      "Open in Maps",
      "See all 3 options",
    ]);
  });
});
