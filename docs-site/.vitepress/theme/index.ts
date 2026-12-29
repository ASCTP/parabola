import DefaultTheme from "vitepress/theme";
import { h } from "vue";
import Versions from "./Versions.vue";
import "./custom.css";

export default {
  extends: DefaultTheme,
  Layout: () =>
    h(DefaultTheme.Layout, null, {
      "nav-bar-content-after": () => h(Versions),
      "doc-before": () => h(Versions, { banner: true }),
      "home-hero-before": () => h(Versions, { banner: true }),
    }),
};
