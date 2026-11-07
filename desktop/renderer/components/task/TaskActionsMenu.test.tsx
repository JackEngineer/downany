import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { taskFixture } from "../../test/taskFixture";
import { buildTaskContextTemplate, calculateTaskMenuPosition } from "./TaskActionsMenu";

afterEach(cleanup);

describe("priority menu scope", () => {
  it.each([[0, "将合集设为高优先级"], [1, "取消合集高优先级"]])(
    "explains that changing a grouped child's priority affects the whole group (%s)",
    (priority, label) => {
      const items = buildTaskContextTemplate(taskFixture({ group_id: "group", priority: Number(priority) }));
      expect(items.find((item) => item.id?.startsWith("priority-"))?.label).toBe(label);
    },
  );

  it("permits priority changes on a cancelled task before retry", () => {
    const items = buildTaskContextTemplate(taskFixture({ status: "cancelled" }));
    expect(items.find((item) => item.id === "priority-high")?.label).toBe("设为高优先级");
  });

  it("does not offer priority changes for a completed result", () => {
    const items = buildTaskContextTemplate(taskFixture({ status: "completed" }));
    expect(items.some((item) => item.id?.startsWith("priority-"))).toBe(false);
  });
});


describe("menu anchor clipping", () => {
  const trigger = {left: 400, right: 438, top: 200, bottom: 238} as DOMRect;
  const menu = {width: 196, height: 300};
  it.each([
    {left: 150, right: 760, top: 250, bottom: 560},
    {left: 150, right: 760, top: 0, bottom: 200},
    {left: 450, right: 760, top: 0, bottom: 560},
    {left: 150, right: 400, top: 0, bottom: 560},
  ])("closes an anchor fully hidden by a scrolling ancestor", clip => {
    expect(calculateTaskMenuPosition(trigger, menu, 760, 560, [clip])).toBeNull();
  });
  it("keeps partially visible anchors usable", () => {
    expect(calculateTaskMenuPosition(trigger, menu, 760, 560,
      [{left: 150, right: 760, top: 220, bottom: 560}])).not.toBeNull();
  });
});
