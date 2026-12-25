import { h, mount as fill } from "../dom.js";
import { t } from "../i18n.js";
import { api } from "../api.js";
import { reloadBootstrap } from "../actions.js";
import { button, errorState, errorText, field, passwordInput, skeleton, toast, toastError, toggle } from "../components/ui.js";

export function gatewayTab(root, ctx) {
  const load = async () => {
    fill(root, skeleton(4));
    try {
      render(await api.gateway());
    } catch (error) {
      fill(root, errorState(t("err.bootstrap"), error, load));
    }
  };

  function render(info) {
    const { configured, cooldown = {} } = info;
    const number = (value, min, max, step = 1) => h("input", { class: "input mono", type: "number", required: true, value, min, max, step });
    const port = number(info.port || 3425, 1, 65535);
    const key = passwordInput({ placeholder: configured ? t("gateway.keep") : "" });
    key.input.required = !configured;
    key.input.pattern = ".*\\S.*";
    const threshold = number(cooldown.threshold ?? 80, 0, 100, "any");
    const minutes = number(cooldown.minutes ?? 60, 1, 43200);
    const admin = passwordInput({ placeholder: info.adminReady ? t("gateway.authorized") : "" });
    const limits = h("div", { class: "stack gap-12", hidden: !cooldown.enabled },
      h("div", { class: "row wrap gap-16" }, field(t("gateway.threshold"), threshold), field(t("gateway.minutes"), minutes)),
      field(t("gateway.admin"), admin, `${t("gateway.distinct")} ${t("gateway.permissions")}`),
      !info.adminReady ? h("p", { class: "note", text: t("gateway.authorize") }) : null);
    const enabled = toggle({ label: t("gateway.cooldown"), hint: t("gateway.rule"), checked: cooldown.enabled,
      onChange: (on) => {
        limits.hidden = !on;
        if (!on) {
          admin.input.value = "";
          if (!threshold.validity.valid) threshold.value = cooldown.threshold ?? 80;
          if (!minutes.validity.valid) minutes.value = cooldown.minutes ?? 60;
        }
      } });
    const save = button(t("gateway.save"), { variant: "primary" });
    const status = h("div", { class: "field-error", role: "alert", text: info.error || "" });
    const form = h("form", { class: "stack gap-16", style: "max-width:560px" },
      h("h2", { class: "sub-title", text: configured ? t(info.reachable ? "prov.gateway.ok" : "prov.gateway.down", { addr: `127.0.0.1:${info.port}` }) : t("gateway.setup") }),
      h("p", { class: "note", text: t("gateway.help") }),
      h("div", { class: "row wrap gap-16" }, field(t("gateway.port"), port), h("div", { class: "grow" }, field(t("gateway.key"), key))),
      h("hr", { class: "divider" }), enabled, limits,
      info.lastAction ? h("p", { class: "note", text: t("gateway.last", { action: info.lastAction }) }) : null,
      h("div", { class: "row wrap" }, save, status));
    form.addEventListener("submit", event => { event.preventDefault(); save.click(); });
    save.addEventListener("click", async (event) => {
      event.preventDefault();
      if (save.disabled || !form.reportValidity()) return;
      const adminKey = enabled.input.checked ? admin.input.value.trim() : "";
      if (adminKey && adminKey === key.input.value.trim()) {
        status.textContent = t("gateway.distinct");
        admin.input.focus();
        return;
      }
      save.disabled = true;
      status.textContent = "";
      save.textContent = t("gateway.saving");
      try {
        const saved = await api.saveGateway({ port: port.valueAsNumber, key: key.input.value.trim(), adminKey,
          cooldown: { enabled: enabled.input.checked, threshold: threshold.valueAsNumber, minutes: minutes.valueAsNumber } });
        key.input.value = "";
        admin.input.value = "";
        render(saved);
        if (saved.error || !saved.configured) return;
        if (saved.cooldown?.enabled && !saved.adminReady) toast(t("gateway.authorize"), "info", { timeout: 10000 });
        else toast(t("common.saved"), "ok");
        await reloadBootstrap().catch(toastError);
        if (!configured && root.isConnected) location.hash = "#/detect";
      } catch (error) {
        status.textContent = errorText(error);
      } finally {
        save.disabled = false;
        save.textContent = t("gateway.save");
      }
    });
    fill(root, form);
  }

  if (ctx.initialGateway) render(ctx.initialGateway);
  else load();
}
