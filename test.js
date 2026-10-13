import { getPlaceScore } from "./utils.js"

(async () => {
  const resp = await getPlaceScore("BAU")

  console.log(resp)
})()
