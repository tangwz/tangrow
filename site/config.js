export const siteConfig = {
  // Enter the display price including its currency, for example "¥129".
  price: "¥129",
  // Optional early-bird price. While set, pages show it with the regular price struck through.
  // Clear it to end the early-bird offer.
  earlyBirdPrice: "¥99",
  // Enable only after the same-origin /nowpay/ service is ready.
  nowpay: false,
  links: {
    xiaohongshu: "",
    douyin: "",
    // Served from this site: GitHub is slow or unreachable for many buyers. `npm run package:site` adds the ZIP.
    download: "./download/tangrow-1.0.0.zip",
  },
};
