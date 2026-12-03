import { TRAVEL_SPEED, haversineKm, travelMinutes, type LatLng, type TravelMode } from "./geo";

/**
 * Who rides with whom (carpools and shared Ubers or Lyfts), worked out by code from what each
 * person told their assistant. No model is involved and the same answers always give the same
 * rides.
 *
 * What goes in, per person: how they said they travel, how many people they can drive
 * (`seats`), whether they would take a ride (`accepts`), and where they start, if they said.
 *
 * How seats are given out:
 *   1. Everyone who can take somebody is a driver, in the order people joined.
 *   2. Seats go to the people who would take a ride, in this order: those who would otherwise
 *      walk or bike, then those on transit or who did not say, then those who would otherwise
 *      take an Uber or Lyft. A carpool first helps the people who have no motor at all.
 *   3. Once the place is chosen, a walker or biker who is there in `OWN_WAY_MIN` minutes anyway
 *      needs no seat, and it goes to the next person waiting. Who rides with whom is then the
 *      arrangement that adds the least driving to that place (`leastDetour`), with each car's
 *      riders in pickup order. A pickup has to be worth it: the way round must cost the driver
 *      no more time than the seat saves the rider, so a car goes a long way for someone facing
 *      an hour's walk and not for someone whose Uber comes to their door. Two people who would
 *      share an Uber are not split up to fill a seat. Someone who gave no start is taken to start at the plan's location.
 *      Before the place is chosen, or for places not on the map, a rider is simply put with the
 *      driver who starts nearest and has a seat; there too, someone who gave no start is taken
 *      to start at the plan's location when it is known (`Origin`).
 *      Either way, a car spends no more than `COLLECT_MAX_MIN` minutes collecting its riders:
 *      from where the driver starts to the last pickup. Whoever no car reaches in that time
 *      gets no seat, and the next person waiting is tried.
 *   4. Whoever would take an Uber or Lyft and got no seat is grouped with others who start
 *      nearby, up to `RIDESHARE_SIZE` to a car. People who gave no start fill the cars with room.
 *
 * Someone who wanted a ride, is not taking an Uber or Lyft and got no seat travels the way they
 * said (`noSeat`).
 *
 * Who HAS a seat is settled before the place is chosen, from seats and need alone, because the
 * optimizer has to know who comes by car (a rider's trip is measured as a drive from their own
 * start, optimizer-handoff.ts). Who rides WITH whom is settled after it, for that place. The
 * place is not chosen to make the pickups easier.
 */

/** The most people one driver can offer to take. */
export const MAX_SEATS = 7;
/** How many people share one Uber or Lyft. */
export const RIDESHARE_SIZE = 4;
/** People who start within this distance of each other can share one. */
export const RIDESHARE_NEAR_KM = 3;
/** A walk or bike ride this short to the chosen place needs no seat: it goes to the next person waiting. */
export const OWN_WAY_MIN = 10;
/** The longest way round a driver makes for one person, in minutes of driving. */
export const PICKUP_MAX_MIN = 30;
/**
 * The longest a car spends collecting its riders, in minutes of driving: from where the driver
 * starts, by each pickup, to the last one. The drive on to the place is not counted. It is one
 * limit for the whole car, however many it takes, so a fuller car has to find its riders closer
 * together. With it the way round is never more than twice this, so the car needs no other cap.
 */
export const COLLECT_MAX_MIN = 20;
/** What not paying for an Uber or Lyft is worth to its rider, counted in minutes, beside the wait it saves. */
export const FARE_AS_MINUTES = 10;
/** Two times this close in minutes count as equal. */
const TIE_MIN = 1e-6;
/** Up to this many riders in one car, every pickup order is tried. */
const EXACT_PICKUPS = 6;
/** Up to this many ways of sharing the riders among the cars, every one is tried. */
const EXACT_ARRANGEMENTS = 20_000;
/** Two arrangements this close in kilometres count as equal, so rounding never picks between them. */
const TIE_KM = 1e-6;

/** What a person said about rides (`ride` in their preferences). */
export type RideAnswer = { seats?: number; accepts?: boolean };

export type RidePerson = {
  id: string;
  mode?: TravelMode | null;
  ride?: RideAnswer;
  start?: LatLng | null;
};

export type Rides<T = string> = {
  /**
   * Every driver with room, and who rides with them. `free` is the seats nobody took. `ordered`:
   * the riders are in the order they are picked up, worked out for the chosen place.
   */
  cars: {
    driver: T;
    riders: T[];
    free: number;
    ordered?: true;
    /**
     * Who they are, beside their names, on a plan's stored rides: the member ids the page already
     * has for everyone in the group. They let the driver of a car be given their own route
     * (route-links.ts) for exactly the car the plan shows, whatever anyone is called.
     */
    driverId?: string;
    riderIds?: string[];
  }[];
  /** Groups sharing an Uber or Lyft; a group of one rides alone. */
  rideshares: T[][];
  /** Wanted a ride, got no seat, and is not taking an Uber or Lyft. */
  noSeat: T[];
};

const isDriver = (p: RidePerson) => (p.ride?.seats ?? 0) > 0;
/** Lower goes first when seats are given out. */
const need = (p: RidePerson) => (p.mode === "walk" || p.mode === "bike" ? 0 : p.mode === "rideshare" ? 2 : 1);
const apart = (a: RidePerson, b: RidePerson) => (a.start && b.start ? haversineKm(a.start, b.start) : null);

/** Where the group is going, once that is known, and where someone who gave no start is taken to be. */
export type Destination = { place: LatLng; center?: LatLng | null };
/**
 * Before the place is chosen: only where someone who gave no start is taken to be. It is the
 * same point `Destination.center` is afterwards, so a seat given now is measured the way it
 * will be then.
 */
export type Origin = { place?: undefined; center?: LatLng | null };

type Car = { person: RidePerson; riders: RidePerson[]; free: number };
type Placed = { person: RidePerson; at: LatLng };

/** Everyone who would take a ride and is not driving, in the order seats are given out. */
function queue(people: readonly RidePerson[]): RidePerson[] {
  return people
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => p.ride?.accepts === true && !isDriver(p))
    .sort((a, b) => need(a.p) - need(b.p) || a.i - b.i)
    .map(({ p }) => p);
}

/** Someone on foot or on a bike who is at the place in a few minutes anyway does not need a seat. */
function closeEnough(p: RidePerson, to: Destination | undefined): boolean {
  if (!to || !p.start || (p.mode !== "walk" && p.mode !== "bike")) return false;
  return travelMinutes(p.start, to.place, p.mode) <= OWN_WAY_MIN;
}

/** Every order the riders of one car can be picked up in. Cars are small. */
function orders<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((first, i) =>
    orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [first, ...rest]),
  );
}

/** The riders taken nearest first, starting from the driver: for a car too full to try every order. */
function nearestFirst(driver: LatLng, riders: readonly Placed[]): Placed[] {
  const left = [...riders];
  const done: Placed[] = [];
  let from = driver;
  while (left.length) {
    left.sort((a, b) => haversineKm(from, a.at) - haversineKm(from, b.at));
    const next = left.shift()!;
    done.push(next);
    from = next.at;
  }
  return done;
}

/** Minutes of driving for a distance as the crow flies, at the speed every drive is measured at (geo.ts). */
const driveMinutes = (km: number) => (km / TRAVEL_SPEED.drive.kmPerHour) * 60;

/** The orders tried for one car's pickups: every one while the car is small, else nearest first. */
const pickupOrders = (driver: LatLng, riders: readonly Placed[]): Placed[][] =>
  riders.length <= EXACT_PICKUPS ? orders(riders) : [nearestFirst(driver, riders)];

/** Kilometres from where the driver starts, by each pickup in this order, to the last one. */
function collectKm(driver: LatLng, order: readonly Placed[]): number {
  let km = 0;
  let from = driver;
  for (const r of order) {
    km += haversineKm(from, r.at);
    from = r.at;
  }
  return km;
}

/** Whether collecting the riders in this order takes the car no more than `COLLECT_MAX_MIN`. */
const collectedInTime = (km: number) => driveMinutes(km) <= COLLECT_MAX_MIN + TIE_MIN;

/**
 * Whether a car can collect these riders in time, in some order, before the place is known.
 * `at` is where each person starts; anyone it cannot place is not measured.
 */
function canCollect(driver: RidePerson, riders: readonly RidePerson[], at: (p: RidePerson) => LatLng | null): boolean {
  const from = at(driver);
  if (!from) return true;
  const placed: Placed[] = riders.flatMap((person) => {
    const start = at(person);
    return start ? [{ person, at: start }] : [];
  });
  if (placed.length === 0) return true;
  return pickupOrders(from, placed).some((order) => collectedInTime(collectKm(from, order)));
}

/**
 * The riders of one car in the order that adds least to the driver's trip, and how many
 * kilometres it adds: start, each pickup, the place, against going straight there. Only orders
 * that collect everyone within `COLLECT_MAX_MIN` count; when there is none, `extraKm` is
 * infinite and the car cannot take these riders. Distances are straight lines (geo.ts), like
 * every other distance in the app.
 */
function bestRoute(driver: LatLng, riders: readonly Placed[], place: LatLng): { order: RidePerson[]; extraKm: number } {
  if (riders.length === 0) return { order: [], extraKm: 0 };
  const direct = haversineKm(driver, place);
  let best = { order: [] as RidePerson[], extraKm: Number.POSITIVE_INFINITY };
  for (const order of pickupOrders(driver, riders)) {
    const collecting = collectKm(driver, order);
    if (!collectedInTime(collecting)) continue;
    const km = collecting + haversineKm(order.at(-1)!.at, place) - direct;
    if (km < best.extraKm - TIE_KM) best = { order: order.map((r) => r.person), extraKm: km };
  }
  return best;
}

/**
 * How many minutes a seat saves someone, against coming the way they said: their own trip to
 * the place less the drive. For someone who would take an Uber it is the wait, and the fare
 * counted as `FARE_AS_MINUTES`. Someone who did not say how they travel is taken to be on transit.
 */
function saving(rider: Placed, place: LatLng): number {
  const mode = rider.person.mode ?? "transit";
  const own = travelMinutes(rider.at, place, mode) + (mode === "rideshare" ? FARE_AS_MINUTES : 0);
  return own - travelMinutes(rider.at, place, "drive");
}

/** Who shares an Uber or Lyft: people who start near each other, up to `RIDESHARE_SIZE` to a car. */
function shareRides(everyone: readonly RidePerson[], taking: ReadonlySet<string>): RidePerson[][] {
  // In the order people joined, whoever they are, so the groups do not turn on how they were gathered.
  const hailing = everyone.filter((p) => taking.has(p.id));
  const located = hailing.filter((p) => p.start);
  const rideshares: RidePerson[][] = [];
  const grouped = new Set<string>();
  for (const first of located) {
    if (grouped.has(first.id)) continue;
    const others = located
      .filter((p) => p.id !== first.id && !grouped.has(p.id))
      .map((p) => ({ p, km: apart(first, p)! }))
      .filter((x) => x.km <= RIDESHARE_NEAR_KM)
      .sort((a, b) => a.km - b.km)
      .slice(0, RIDESHARE_SIZE - 1)
      .map((x) => x.p);
    const group = [first, ...others];
    group.forEach((p) => grouped.add(p.id));
    rideshares.push(group);
  }
  // People who gave no start fill the cars with room.
  for (const p of hailing.filter((x) => !x.start)) {
    const room = rideshares.filter((g) => g.length < RIDESHARE_SIZE).sort((a, b) => a.length - b.length)[0];
    if (room) room.push(p);
    else rideshares.push([p]);
  }
  return rideshares;
}

/**
 * Who rides in which car, for a place that has been chosen. Every way of sharing the people who
 * want a ride among the cars is looked at, with every pickup order within a car, and leaving
 * someone out is one of the ways.
 *
 * A pickup has to be worth it. A driver takes someone only when
 *   - fetching that person alone costs the driver no more minutes than the seat saves the rider,
 *     and no more than `PICKUP_MAX_MIN`: a long way round is worth it for someone facing an
 *     hour's walk, and not for someone whose Uber would come to their door;
 *   - the car has all its riders within `COLLECT_MAX_MIN` of setting off, in the order it
 *     picks them up;
 *   - the car's whole way round is no more than it saves its riders together.
 *
 * Among the arrangements that pass, the best is, in this order:
 *   1. the most people seated who would otherwise walk or bike, then the most on transit;
 *   2. the fewest Ubers or Lyfts still needed, then the fewest people left to take one alone:
 *      taking one of two people who would have shared a car helps nobody, it only leaves the
 *      other to pay for it alone;
 *   3. the least driving added in all, then the most people seated;
 *   4. riders with the driver who starts nearer to them; and only then the first found, which is
 *      cars in the order their drivers joined. So it does not turn on how the riders are listed.
 *
 * Groups are small, so looking at every arrangement is exact; a very large one falls back to
 * seating riders one at a time, in the order seats are given out, where each adds least.
 *
 * `hailing` is the ids of everyone else who takes an Uber or Lyft whatever happens here. Returns null when
 * it cannot be worked out: somebody has no start and the plan has no centre.
 */
function leastDetour(
  everyone: readonly RidePerson[],
  cars: readonly Car[],
  wanting: readonly RidePerson[],
  hailing: readonly string[],
  to: Destination,
): Car[] | null {
  const at = (p: RidePerson) => p.start ?? to.center ?? null;
  if (cars.some((c) => !at(c.person)) || wanting.some((p) => !at(p))) return null;
  const riders: Placed[] = wanting.map((person) => ({ person, at: at(person)! }));
  const saved = riders.map((r) => saving(r, to.place));
  // Whether each driver may fetch each rider at all: by themselves, is it worth the way round?
  const mayFetch = cars.map((car) =>
    riders.map((rider, r) => {
      const alone = driveMinutes(bestRoute(at(car.person)!, [rider], to.place).extraKm);
      return alone <= Math.min(saved[r], PICKUP_MAX_MIN) + TIE_MIN;
    }),
  );
  // The same car with the same riders comes up in many arrangements: its best route is worked out once.
  const routeCache = new Map<string, { order: RidePerson[]; extraKm: number }>();
  const routeOf = (car: number, mine: readonly number[]) => {
    const key = `${car}:${mine.join(",")}`;
    let route = routeCache.get(key);
    if (!route) {
      route = bestRoute(
        at(cars[car].person)!,
        mine.map((r) => riders[r]),
        to.place,
      );
      routeCache.set(key, route);
    }
    return route;
  };

  type Found = {
    /** People in a car, by how much they need one: [walk or bike, transit, Uber]. */
    seated: [number, number, number];
    ubers: number;
    alone: number;
    total: number;
    apart: number;
    routes: RidePerson[][];
  };
  /** What an arrangement comes to, or null when a pickup in it is not worth it. */
  const cost = (assignment: readonly number[]): Found | null => {
    const found: Found = { seated: [0, 0, 0], ubers: 0, alone: 0, total: 0, apart: 0, routes: [] };
    for (const [i, car] of cars.entries()) {
      const mine = riders.flatMap((_, r) => (assignment[r] === i ? [r] : []));
      if (mine.some((r) => !mayFetch[i][r])) return null;
      const route = routeOf(i, mine);
      // No order collects these riders in time.
      if (!Number.isFinite(route.extraKm)) return null;
      const minutes = driveMinutes(route.extraKm);
      const worth = mine.reduce((sum, r) => sum + saved[r], 0);
      if (minutes > worth + TIE_MIN) return null;
      found.total += route.extraKm;
      for (const r of mine) {
        found.apart += haversineKm(at(car.person)!, riders[r].at);
        found.seated[need(riders[r].person)]++;
      }
      found.routes.push(route.order);
    }
    const left = riders.flatMap((r, i) => (assignment[i] === -1 && r.person.mode === "rideshare" ? [r.person.id] : []));
    const shared = shareRides(everyone, new Set([...hailing, ...left]));
    found.ubers = shared.length;
    found.alone = shared.filter((g) => g.length === 1).length;
    return found;
  };
  const better = (a: Found, b: Found | null) => {
    if (!b) return true;
    for (const tier of [0, 1] as const) if (a.seated[tier] !== b.seated[tier]) return a.seated[tier] > b.seated[tier];
    if (a.ubers !== b.ubers) return a.ubers < b.ubers;
    if (a.alone !== b.alone) return a.alone < b.alone;
    if (Math.abs(a.total - b.total) > TIE_KM) return a.total < b.total;
    if (a.seated[2] !== b.seated[2]) return a.seated[2] > b.seated[2];
    return a.apart < b.apart - TIE_KM;
  };

  // -1 is "in no car".
  const assignment: number[] = riders.map(() => -1);
  const used = cars.map(() => 0);
  let best: Found | null = null;
  if ((cars.length + 1) ** riders.length <= EXACT_ARRANGEMENTS) {
    const visit = (r: number) => {
      if (r === riders.length) {
        const found = cost(assignment);
        if (found && better(found, best)) best = found;
        return;
      }
      for (let i = 0; i < cars.length; i++) {
        if (used[i] >= cars[i].free || !mayFetch[i][r]) continue;
        used[i]++;
        assignment[r] = i;
        visit(r + 1);
        used[i]--;
      }
      assignment[r] = -1;
      visit(r + 1);
    };
    visit(0);
  } else {
    riders.forEach((_, r) => {
      let pick = -1;
      let least: Found | null = null;
      for (let i = 0; i < cars.length; i++) {
        if (used[i] >= cars[i].free || !mayFetch[i][r]) continue;
        assignment[r] = i;
        const found = cost(assignment);
        if (found && (!least || found.total < least.total - TIE_KM)) [pick, least] = [i, found];
      }
      assignment[r] = pick;
      if (pick >= 0) used[pick]++;
    });
    best = cost(assignment);
  }
  const routes = (best as Found | null)?.routes;
  if (!routes) return null;
  return cars.map((car, i) => ({ person: car.person, riders: routes[i], free: car.free - routes[i].length }));
}

/**
 * The rides for a group. Without `to` (the place is not chosen yet, or is not on the map) it
 * says who has a seat, with each rider put in the car that starts nearest. With `to` it is the
 * plan's own rides: who rides with whom is what adds least driving to that place, in pickup order.
 * Pass the plan's centre either way (`Origin` before the place is chosen), so that someone who
 * gave no start is measured from the same point both times.
 */
export function planRides(people: readonly RidePerson[], where?: Destination | Origin): Rides {
  const to: Destination | undefined = where?.place ? where : undefined;
  /** Where someone starts, before the place is chosen. */
  const at = (p: RidePerson) => p.start ?? where?.center ?? null;
  const cars: Car[] = people.filter(isDriver).map((p) => ({ person: p, riders: [], free: p.ride!.seats! }));
  const wanting = queue(people).filter((p) => !closeEnough(p, to));
  // An Uber or Lyft is shared by people who answered about rides at all: they were told that
  // whoever shares one is named. Someone who only said "I'll take an Uber" is left out of it.
  // It comes to the rider, so who shares one goes by where they start, not by the place.
  // These take one whatever the cars do: they said no to a ride, or are near enough not to need one.
  const inQueue = new Set(wanting.map((p) => p.id));
  const alwaysHailing = people
    .filter((p) => p.mode === "rideshare" && p.ride && !isDriver(p) && !inQueue.has(p.id))
    .map((p) => p.id);
  let filled = to ? leastDetour(people, cars, wanting, alwaysHailing, to) : null;
  const ordered = filled !== null;
  if (!filled) {
    for (const rider of wanting) {
      // A car too far to collect them in time is passed over; with none, the next person is tried.
      const open = cars.filter((c) => c.free > 0 && canCollect(c.person, [...c.riders, rider], at));
      if (open.length === 0) continue;
      const from = at(rider);
      const near = open
        .map((c) => ({ c, km: from && at(c.person) ? haversineKm(from, at(c.person)!) : null }))
        .filter((x): x is { c: Car; km: number } => x.km !== null)
        .sort((a, b) => a.km - b.km)[0]?.c;
      // `sort` is stable, so equal cars stay in the order their drivers joined.
      const car = near ?? [...open].sort((a, b) => b.free - a.free)[0];
      car.riders.push(rider);
      car.free -= 1;
    }
    filled = cars;
  }

  const seated = new Set(filled.flatMap((c) => c.riders.map((r) => r.id)));

  const rideshares = shareRides(
    people,
    new Set([...alwaysHailing, ...wanting.filter((p) => p.mode === "rideshare" && !seated.has(p.id)).map((p) => p.id)]),
  );

  return {
    cars: filled.map((c) => ({
      driver: c.person.id,
      riders: c.riders.map((r) => r.id),
      free: c.free,
      ...(ordered && c.riders.length > 1 ? { ordered: true as const } : {}),
    })),
    rideshares: rideshares.map((g) => g.map((p) => p.id)),
    noSeat: wanting.filter((p) => !seated.has(p.id) && p.mode !== "rideshare").map((p) => p.id),
  };
}

/**
 * How each person actually travels once the rides are known: a rider goes by car, everyone else
 * the way they said. Null when they did not say.
 */
export function effectiveModes(people: readonly RidePerson[], rides: Rides = planRides(people)): (TravelMode | null)[] {
  const riding = new Set(rides.cars.flatMap((c) => c.riders));
  return people.map((p) => (riding.has(p.id) || isDriver(p) ? "drive" : (p.mode ?? null)));
}

/**
 * Whether every person is in a car of some kind: then the group can go further than a walk
 * allows. `center` is the plan's location, where someone who gave no start is taken to be.
 *
 * Someone who said neither where they start nor how they travel, and has no seat, is taken to
 * be seeing to their own way there and able to go anywhere: they do not hold the group to
 * walking distance. At least one person must really be in a car, so a group that said nothing
 * at all is not sent further out.
 */
export function everyoneRides(people: readonly RidePerson[], center?: LatLng | null): boolean {
  const modes = effectiveModes(people, planRides(people, { center }));
  const inCar = (m: TravelMode | null) => m === "drive" || m === "rideshare";
  const ownWay = (p: RidePerson, m: TravelMode | null) => m === null && !p.start;
  return modes.some(inCar) && people.every((p, i) => inCar(modes[i]) || ownWay(p, modes[i]));
}

/** The same rides with each id replaced, for naming people. Anyone `label` does not know is dropped. */
export function relabel<T>(rides: Rides, label: (id: string) => T | undefined): Rides<T> {
  const known = (ids: readonly string[]) => ids.flatMap((id) => (label(id) === undefined ? [] : [label(id)!]));
  return {
    cars: rides.cars.flatMap((c) => {
      const driver = label(c.driver);
      return driver === undefined
        ? []
        : [{ driver, riders: known(c.riders), free: c.free, ...(c.ordered ? { ordered: true as const } : {}) }];
    }),
    rideshares: rides.rideshares.map(known).filter((g) => g.length > 0),
    noSeat: known(rides.noSeat),
  };
}

/** Whether there is anything to show. */
export const hasRides = (rides: Rides<unknown> | undefined): boolean =>
  !!rides && (rides.cars.length > 0 || rides.rideshares.length > 0 || rides.noSeat.length > 0);

const list = (names: readonly string[]) =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** The rides in sentences, for the plan: "Sam drives Alex and Jo." */
export function describeRides(rides: Rides<string>): string[] {
  const lines: string[] = [];
  for (const car of rides.cars) {
    const room = car.free > 0 ? ` (${car.free} ${car.free === 1 ? "seat" : "seats"} free)` : "";
    const first = car.ordered && car.riders.length > 1 ? `, picking up ${car.riders[0]} first` : "";
    lines.push(
      car.riders.length
        ? `${car.driver} drives ${list(car.riders)}${first}${room}.`
        : `${car.driver} is driving${room}.`,
    );
  }
  for (const group of rides.rideshares)
    lines.push(group.length === 1 ? `${group[0]} takes an Uber or Lyft.` : `${list(group)} share an Uber or Lyft.`);
  if (rides.noSeat.length) lines.push(`No seat yet for ${list(rides.noSeat)}, who would take a ride.`);
  return lines;
}
