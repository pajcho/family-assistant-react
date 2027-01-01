import { CATEGORY_ICON_KEYS, type CategoryIconKey } from "@/components/budget/categoryIcons";
import { normalizeTerm } from "@/components/search/searchPages";

/** Each icon's name, then more words that find it: what a family would use it for. */
const ICON_WORDS: Record<CategoryIconKey, readonly [name: string, words: string]> = {
  // Food and drink
  cart: ["Kolica", "namirnice hrana ishrana kupovina prodavnica market samoposluga"],
  basket: ["Korpa", "namirnice hrana kupovina pijaca piljara nabavka"],
  bag: ["Kesa", "kupovina šoping shopping prodavnica torba tašna butik"],
  apple: ["Jabuka", "voće zdrava hrana pijaca užina"],
  carrot: ["Šargarepa", "povrće zdrava hrana pijaca"],
  bread: ["Kroasan", "pekara hleb pecivo burek doručak hrana"],
  meat: ["Meso", "mesara roštilj hrana"],
  fish: ["Riba", "ribarnica pecanje akvarijum hrana"],
  milk: ["Mleko", "mlečni proizvodi jogurt sir hrana"],
  egg: ["Jaje", "jaja uskrs doručak hrana"],
  wheat: ["Žito", "slava brašno pšenica"],
  pizza: ["Pica", "pizza picerija brza hrana dostava"],
  burger: ["Hamburger", "burger pljeskavica brza hrana dostava roštilj"],
  utensils: ["Viljuška", "restoran kafana ručak večera obrok hrana pribor"],
  pot: ["Šerpa", "kuvanje kuhinja lonac posuđe sudovi ručak"],
  coffee: ["Kafa", "kafić čaj doručak"],
  juice: ["Sok", "sokovi piće"],
  beer: ["Pivo", "piće alkohol kafana izlazak izlasci"],
  wine: ["Vino", "piće alkohol izlazak izlasci"],
  "ice-cream": ["Sladoled", "poslastičarnica slatkiši desert"],
  candy: ["Bombona", "slatkiši poslastice čokolada grickalice"],
  cake: ["Torta", "rođendan kolač poslastičarnica slatkiši proslava slavlje"],
  // Home and bills
  home: ["Kuća", "stan dom stanovanje domaćinstvo"],
  building: ["Zgrada", "stan stanovanje komunalije infostan smeće održavanje"],
  key: ["Ključ", "kirija stanarina najam stan iznajmljivanje"],
  bolt: ["Munja", "struja režije računi energija"],
  water: ["Voda", "vodovod režije računi"],
  flame: ["Plamen", "gas grejanje ogrev drva vatra režije"],
  radiator: ["Radijator", "grejanje toplana režije"],
  "air-conditioner": ["Klima", "hlađenje grejanje uređaj"],
  lightbulb: ["Sijalica", "struja rasveta svetlo ideja"],
  wrench: ["Alat", "majstor popravka servis kvar održavanje"],
  hammer: ["Čekić", "majstor renoviranje radovi gradnja popravka alat"],
  "paint-roller": ["Valjak", "krečenje farbanje moler renoviranje"],
  sofa: ["Kauč", "nameštaj garnitura fotelja dnevna soba"],
  bed: ["Krevet", "nameštaj dušek posteljina spavaća soba smeštaj"],
  bath: ["Kada", "kupatilo kupanje higijena"],
  "washing-machine": ["Veš mašina", "bela tehnika kućni aparati pranje veša"],
  fridge: ["Frižider", "bela tehnika kućni aparati zamrzivač kuhinja"],
  cleaning: ["Četka", "čišćenje spremanje kućna hemija higijena"],
  flower: ["Cvet", "cveće cvećara buket biljke bašta"],
  sprout: ["Biljka", "bašta dvorište vrt sadnice"],
  "pine-tree": ["Jelka", "nova godina božić praznik praznici drvo šuma priroda"],
  shield: ["Štit", "osiguranje polisa zaštita alarm obezbeđenje"],
  // Transport and travel
  car: ["Automobil", "auto kola vozilo registracija servis tehnički pregled gume"],
  fuel: ["Gorivo", "benzin dizel gas pumpa auto kola"],
  parking: ["Parking", "garaža parkiranje auto kola"],
  road: ["Put", "putarina autoput vinjeta"],
  bus: ["Autobus", "bus gradski prevoz karta"],
  train: ["Voz", "železnica metro tramvaj prevoz karta"],
  taxi: ["Taksi", "taxi prevoz vožnja"],
  bike: ["Bicikl", "vožnja sport"],
  motorbike: ["Motor", "motocikl skuter vožnja"],
  truck: ["Kamion", "prevoz dostava selidba transport kombi"],
  plane: ["Avion", "avionska karta let aerodrom putovanje odmor"],
  luggage: ["Kofer", "putovanje odmor letovanje zimovanje"],
  "palm-tree": ["Palma", "letovanje more plaža odmor"],
  mountain: ["Planina", "zimovanje skijanje izlet odmor priroda"],
  tent: ["Šator", "kampovanje kamp izlet odmor priroda"],
  hotel: ["Hotel", "smeštaj noćenje apartman recepcija odmor"],
  // Health and care
  heart: ["Srce", "ljubav zdravlje porodica"],
  pulse: ["Puls", "zdravlje bolnica pregled lekar terapija"],
  stethoscope: ["Stetoskop", "lekar doktor zdravlje pregled bolnica ordinacija"],
  pill: ["Lek", "lekovi apoteka tablete vitamini zdravlje"],
  syringe: ["Špric", "vakcina injekcija krv analize zdravlje"],
  smile: ["Osmeh", "zubar zubi stomatolog"],
  glasses: ["Naočare", "optika očni lekar sočiva vid"],
  scissors: ["Makaze", "frizer frizerski šišanje kosa salon"],
  sparkles: ["Sjaj", "kozmetika šminka lepota nega parfem salon"],
  soap: ["Sapun", "higijena drogerija kozmetika šampon"],
  dumbbell: ["Teg", "teretana trening treninzi vežbanje fitnes rekreacija sport članarina"],
  beaker: ["Laboratorija", "analize hemija eksperiment"],
  // Children and school
  baby: ["Beba", "pelene deca dete dadilja jaslice"],
  "toy-brick": ["Kocka", "igračke lego deca igra vrtić"],
  puzzle: ["Slagalica", "igračke igra deca hobi"],
  academic: ["Diplomska kapa", "škola fakultet školarina obrazovanje studije kurs"],
  school: ["Škola", "vrtić školarina obrazovanje deca"],
  backpack: ["Ranac", "škola školski đak ekskurzija izlet"],
  pencil: ["Olovka", "školski pribor sveske pisanje škola"],
  book: ["Knjiga", "knjižara udžbenici čitanje škola"],
  palette: ["Paleta", "crtanje slikanje boje likovno umetnost hobi"],
  piano: ["Klavir", "muzička škola muzika instrument časovi"],
  guitar: ["Gitara", "muzička škola muzika instrument časovi"],
  languages: ["Strani jezik", "engleski nemački kurs časovi"],
  // Free time and celebrations
  ticket: ["Ulaznica", "karta izlazak izlasci zabava koncert utakmica događaj"],
  film: ["Film", "bioskop serije netflix izlazak izlasci zabava"],
  theater: ["Maske", "pozorište predstava gluma kultura"],
  music: ["Nota", "muzika koncert pesma hor ples folklor"],
  newspaper: ["Novine", "časopisi štampa trafika"],
  camera: ["Fotoaparat", "fotografija slike slikanje kamera"],
  gamepad: ["Džojstik", "igrice konzola video igre zabava"],
  dice: ["Kockice", "društvene igre igra kladionica lutrija"],
  ball: ["Lopta", "sport trening treninzi fudbal košarka odbojka tenis utakmica klub"],
  trophy: ["Pehar", "sport takmičenje turnir nagrada klub"],
  pool: ["Bazen", "plivanje kupanje sport"],
  gift: ["Poklon", "rođendan praznik praznici iznenađenje"],
  party: ["Konfete", "proslava žurka slavlje rođendan nova godina"],
  balloon: ["Balon", "rođendan proslava žurka deca"],
  church: ["Crkva", "slava krštenje svadba venčanje sahrana praznik praznici"],
  // Clothes
  shirt: ["Majica", "odeća garderoba košulja"],
  shoe: ["Patika", "obuća cipele trčanje"],
  watch: ["Sat", "ručni nakit"],
  gem: ["Dijamant", "nakit prsten zlato luksuz"],
  // Pets
  paw: ["Šapa", "kućni ljubimac ljubimci životinje pas mačka veterinar"],
  dog: ["Pas", "psi kuče kućni ljubimac ljubimci veterinar hrana"],
  cat: ["Mačka", "mače kućni ljubimac ljubimci veterinar posip hrana"],
  // Phone, internet, devices
  phone: ["Telefon", "mobilni računi pretplata"],
  wifi: ["Wi-Fi", "wifi internet ruter računi"],
  tv: ["Televizor", "tv televizija kablovska pretplata"],
  laptop: ["Laptop", "računar kompjuter tablet tehnika elektronika"],
  headphones: ["Slušalice", "muzika tehnika elektronika"],
  plug: ["Utikač", "struja aparati tehnika elektronika punjač"],
  repeat: ["Pretplata", "članarina mesečno ponavljanje netflix"],
  // Money and work
  banknotes: ["Novčanice", "novac pare keš gotovina plata"],
  card: ["Kartica", "banka rate kredit plaćanje"],
  wallet: ["Novčanik", "novac pare džeparac"],
  bank: ["Banka", "kredit porez opština država takse"],
  "piggy-bank": ["Kasica", "štednja ušteda prasica novac"],
  loan: ["Pozajmica", "dug dugovi zajam kredit novac"],
  receipt: ["Račun", "režije troškovi"],
  percent: ["Procenat", "popust akcija kamata porez"],
  chart: ["Grafikon", "ulaganje investicije akcije berza"],
  briefcase: ["Aktovka", "posao firma kancelarija"],
  document: ["Dokument", "papiri ugovor takse pasoš"],
  scale: ["Vaga", "advokat sud notar pravo kazna"],
  package: ["Paket", "pošta dostava kurir pošiljka onlajn kupovina"],
  donation: ["Donacija", "humanitarno pomoć dobrotvorno"],
  // Everything else
  people: ["Ljudi", "porodica prijatelji deca roditelji rodbina"],
  cigarette: ["Cigareta", "duvan pušenje trafika"],
  umbrella: ["Kišobran", "osiguranje rezerva zaštita hitno"],
  star: ["Zvezda", "omiljeno želje posebno"],
  box: ["Kutija", "ostalo razno sitnice"],
  tag: ["Etiketa", "ostalo razno oznaka"],
};

/** The Serbian name of an icon, for a tooltip and for screen readers. */
export function categoryIconName(key: CategoryIconKey): string {
  return ICON_WORDS[key][0];
}

/** Lowercase words without diacritics. "đ" may be typed as "dj" or as a plain "d". */
function splitWords(text: string): string[] {
  return normalizeTerm(text)
    .replaceAll("dj", "d")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** 3 for the very word, 2 for its other case ("knjige" and "knjiga"), 1 for its beginning. */
function closeness(typed: string, word: string): number {
  if (typed === word) return 3;
  const stem = word.replace(/[aeiou]$/, "");
  if (typed.startsWith(stem) && /^[aeiou]?m?$/.test(typed.slice(stem.length))) return 2;
  return word.startsWith(typed) ? 1 : 0;
}

/**
 * Icons for what was typed, best match first. One matching word is enough, so a
 * whole category name works too ("Odeća i obuća"). Only the last word may be
 * unfinished, and an icon's own name counts a bit more than its other words. An
 * empty term gives every icon in the picker's order.
 */
export function searchCategoryIcons(term: string): readonly CategoryIconKey[] {
  const typed = splitWords(term);
  if (typed.length === 0) return CATEGORY_ICON_KEYS;

  const score = (key: CategoryIconKey) => {
    const [name, words] = ICON_WORDS[key].map(splitWords);
    return typed.reduce((sum, word, i) => {
      const best = Math.max(
        ...name.map((w) => 1.2 * closeness(word, w)),
        ...words.map((w) => closeness(word, w)),
      );
      return best >= 2 || i === typed.length - 1 ? sum + best : sum;
    }, 0);
  };

  return CATEGORY_ICON_KEYS.map((key) => ({ key, score: score(key) }))
    .filter((icon) => icon.score > 0)
    .toSorted((a, b) => b.score - a.score)
    .map((icon) => icon.key);
}
