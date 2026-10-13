import { load } from "cheerio";
import axios from "axios";

export async function getPlaceScore(name) {
    const resp = await axios.get("https://tablica-rejestracyjna.pl/BAU");
    const html = resp.data;

    const $ = load(html);

    return parseInt($(".pages").children().last().text())
}
