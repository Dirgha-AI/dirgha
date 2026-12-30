import { render } from "@testing-library/react";
import { expect, it } from "vitest";

import type { SettingsSectionProps } from "../settingsSections";
import { RepositoriesSection } from "./RepositoriesSection";

it("localizes repository unavailability, punctuation and emphasis together", () => {
  const { container } = render(
    <RepositoriesSection
      runtime={{} as SettingsSectionProps["runtime"]}
      project={null}
      settings={null}
      busy={false}
      scope="user"
      onRefresh={() => Promise.resolve()}
      onUpdate={() => Promise.resolve(false)}
    />,
  );
  const notice = container.querySelectorAll("p").item(1);
  expect(notice?.querySelector("strong")?.textContent).toBe(
    "Not available yet",
  );
  expect(notice?.textContent).toBe(
    "Not available yet — connecting or managing additional repositories from Settings. Use the sidebar to open or switch projects.",
  );
});
