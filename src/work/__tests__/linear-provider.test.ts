/** Licensed under the Apache License, Version 2.0. */
import { describe, expect, it } from "vitest";
import { createLinearProvider, linearIssueId, type LinearIssueNode } from "../linear-provider.js";
import { WorkItemError } from "../types.js";

interface GraphqlRequest {
  query: string;
  variables: Record<string, unknown>;
}

function parent(): LinearIssueNode {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    identifier: "ENG-1",
    title: "Parent",
    description: "Parent description",
    priority: 1,
    estimate: 5,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    completedAt: "2026-12-03T00:00:00.000Z",
    state: { id: "state-done", name: "In Review", type: "completed" },
    team: { id: "team-eng", key: "ENG", name: "Engineering" },
    project: { id: "project-parser", name: "Parser" },
    cycle: { id: "cycle-12", name: "Sprint 12", number: 12 },
    assignee: { id: "user-salik", name: "Salik" },
    labels: { nodes: [{ id: "label-bug", name: "bug" }] },
  };
}

function child(): LinearIssueNode {
  return {
    ...parent(),
    id: "22222222-2222-4222-8222-222222222222",
    identifier: "ENG-2",
    title: "Child",
    description:
      "## Acceptance\n- [ ] exact item identity\n- [ ] idempotent operations",
    parent: { id: "11111111-1111-4111-8111-111111111111", identifier: "ENG-1", team: parent().team },
    children: undefined,
  };
}

async function fakeLinear(
  handle: (request: GraphqlRequest) => unknown,
): Promise<{ fetchImpl: typeof fetch; requests: GraphqlRequest[] }> {
  const requests: GraphqlRequest[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as GraphqlRequest;
    requests.push(request);
    const result = await handle(request);
    return new Response(
      JSON.stringify(
        "errors" in (result as Record<string, unknown>)
          ? result
          : { data: result },
      ),
      { status: 200 },
    );
  };
  return { fetchImpl, requests };
}

function mutation(
  request: GraphqlRequest,
  name: "issueCreate" | "issueUpdate",
): Record<string, unknown> {
  expect(request.query).toContain(
    `mutation ${name === "issueCreate" ? "IssueCreate" : "IssueUpdate"}`,
  );
  const input = (request.variables.input ?? {}) as Record<string, unknown>;
  return {
    [name]: {
      success: true,
      issue: { ...parent(), ...input, identifier: 'ENG-2' },
    },
  };
}

describe("Linear work item fields and hierarchy", () => {
  it("accepts Linear identifiers and rejects malformed or local ids", () => {
    const uuid = "00000000-0000-4000-8000-000000000000";
    expect(linearIssueId(uuid)).toBe(uuid);
    expect(linearIssueId("linear:eng-1")).toBe("ENG-1");
    expect(() => linearIssueId("github:acme/dirgha#1")).toThrow(WorkItemError);
  });

  it("maps native parent/child relationships and all supported issue fields", async () => {
    const { fetchImpl, requests } = await fakeLinear(() => ({
      issue: {
        ...parent(),
        children: { nodes: [child()], pageInfo: { hasNextPage: false } },
      },
    }));
    const item = await createLinearProvider({
      apiKey: "not-a-real-key",
      fetchImpl,
    }).get("linear:eng-1");

    expect(item).toMatchObject({
      id: "linear:ENG-1",
      externalId: "ENG-1",
      status: "done",
      priority: 1,
      estimate: 5,
      team: "ENG",
      project: "Parser",
      assignee: "Salik",
      labels: ["bug"],
      cycle: "Sprint 12",
      createdAt: "2026-12-01T00:00:00.000Z",
      completedAt: "2026-12-03T00:00:00.000Z",
    });
    expect(item.children).toHaveLength(1);
    expect(item.children![0]).toMatchObject({
      id: "linear:ENG-2",
      externalId: "ENG-2",
      parent: "linear:ENG-1",
      acceptance: ["exact item identity", "idempotent operations"],
    });
    expect(requests[0]!.variables).toEqual({ id: "ENG-1" });
    expect(requests[0]!.query).toContain("children(first: 100)");
  });

  it('maps detailed fields, nested children and all issue pages', async () => {
    let page = 0;
    const { fetchImpl, requests } = await fakeLinear((request) => {
      if (request.query.includes('WorkItemChildren')) {
        page += 1;
        return {
          issue: {
            children: {
              nodes: [{ ...child(), identifier: 'ENG-3' }],
              pageInfo: { hasNextPage: false },
            },
          },
        };
      }
      return {
        issue: {
          ...parent(),
          children: { nodes: [child()], pageInfo: { hasNextPage: true, endCursor: 'child-page-2' } },
        },
      };
    });
    const item = await createLinearProvider({ apiKey: 'test', fetchImpl }).get('ENG-1');
    expect(item.children?.map((entry) => entry.id)).toEqual(['linear:ENG-2', 'linear:ENG-3']);
    expect(page).toBe(1);
    expect(requests[1]?.variables).toEqual({ id: 'ENG-1', after: 'child-page-2' });
  });

  it('lists children by a server-side parent filter and follows pagination', async () => {
    const { fetchImpl, requests } = await fakeLinear((request) => {
      if (request.query.includes('query WorkItemRef')) return { issue: parent() };
      const after = request.variables.after;
      return {
        issues: {
          nodes: [after ? { ...child(), identifier: "ENG-3" } : child()],
          pageInfo: after
            ? { hasNextPage: false }
            : { hasNextPage: true, endCursor: "page-2" },
        },
      };
    });
    const provider = createLinearProvider({ apiKey: "test", fetchImpl });
    const items = await provider.list({ parent: "linear:ENG-1" });

    expect(items.map((item) => item.id)).toEqual([
      "linear:ENG-2",
      "linear:ENG-3",
    ]);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.variables).toEqual({ id: 'ENG-1' });
    expect(requests[1]!.variables.filter).toEqual({
      parent: { id: { eq: parent().id } },
    });
    expect(requests[1]!.variables.filter).not.toHaveProperty('team');
    expect(requests[2]!.variables.after).toBe('page-2');
  });

  it("creates a sub-item with its parent UUID and inherited team", async () => {
    const { fetchImpl, requests } = await fakeLinear((request) => {
      if (request.query.includes("mutation IssueCreate"))
        return mutation(request, "issueCreate");
      return {
        issue:
          request.variables.id === "ENG-1"
            ? { ...parent(), children: { nodes: [] } }
            : child(),
      };
    });
    const provider = createLinearProvider({ apiKey: "test", fetchImpl });
    const created = await provider.create({
      title: "Child",
      parent: "linear:ENG-1",
      estimate: 3,
      labels: [],
    });

    expect(created.parent).toBe("linear:ENG-1");
    expect(requests[0]!.query).not.toContain("IssueCreate");
    const create = requests.find((request) =>
      request.query.includes("mutation IssueCreate"),
    )!;
    expect(create.variables.input).toMatchObject({
      parentId: "11111111-1111-4111-8111-111111111111",
      teamId: "team-eng",
      estimate: 3,
    });
    expect(
      requests.some((request) =>
        request.query.includes('query WorkItemTeams'),
      ),
    ).toBe(false);
    expect(created.id).toBe("linear:ENG-2");
  });

  it("represents existing issue fields in create variables", async () => {
    const { fetchImpl, requests } = await fakeLinear((request) => {
      if (request.query.includes("query Teams")) {
        return {
          teams: {
            nodes: [{ id: "team-eng", key: "ENG", name: "Engineering" }],
          },
        };
      }
      if (request.query.includes("query Users"))
        return { users: { nodes: [{ id: "user-salik", name: "Salik" }] } };
      if (request.query.includes("query Projects"))
        return {
          projects: { nodes: [{ id: "project-parser", name: "Parser" }] },
        };
      if (request.query.includes("query TeamLabels")) {
        return {
          team: { labels: { nodes: [{ id: "label-bug", name: "bug" }] } },
        };
      }
      if (request.query.includes("query TeamCycles")) {
        return {
          team: {
            cycles: {
              nodes: [{ id: "cycle-12", name: "Sprint 12", number: 12 }],
            },
          },
        };
      }
      if (request.query.includes("query WorkflowStates")) {
        return {
          workflowStates: {
            nodes: [{ id: "state-triage", name: "Triage", type: "triage" }],
          },
        };
      }
      if (request.query.includes("mutation IssueCreate"))
        return mutation(request, "issueCreate");
      return { issue: { ...parent(), children: { nodes: [] } } };
    });
    const provider = createLinearProvider({ apiKey: "test", fetchImpl });
    await provider.create({
      title: "Full issue",
      team: "eng",
      priority: 2,
      estimate: 5,
      status: "triage",
      assignee: "salik",
      project: "parser",
      labels: ["BUG"],
      cycle: "12",
    });

    const create = requests.find((request) =>
      request.query.includes("mutation IssueCreate"),
    )!;
    expect(create.variables.input).toEqual({
      teamId: "team-eng",
      title: "Full issue",
      description: "",
      priority: 2,
      estimate: 5,
      stateId: "state-triage",
      assigneeId: "user-salik",
      projectId: "project-parser",
      labelIds: ["label-bug"],
      cycleId: "cycle-12",
    });
  });

  it("updates fields, reparents by UUID and clears optional fields without a fake no-op mutation", async () => {
    const updates: Record<string, unknown>[] = [];
    let current = child();
    const { fetchImpl, requests } = await fakeLinear((request) => {
      if (request.query.includes("IssueTeam"))
        return { issue: { team: current.team ?? { id: "team-eng" } } };
      if (request.query.includes("query Teams"))
        return { teams: { nodes: [parent().team!] } };
      if (request.query.includes("query Projects"))
        return {
          projects: { nodes: [{ id: "project-parser", name: "Parser" }] },
        };
      if (request.query.includes("query TeamLabels")) {
        return {
          team: { labels: { nodes: [{ id: "label-bug", name: "bug" }] } },
        };
      }
      if (request.query.includes("query TeamCycles"))
        return { team: { cycles: { nodes: [] } } };
      if (request.query.includes("mutation IssueUpdate")) {
        const input = request.variables.input as Record<string, unknown>;
        updates.push(input);
        if (input.parentId === null) current = { ...current, parent: null };
        if (input.parentId) current = { ...current, parent: parent() };
        if (input.teamId) current = { ...current, team: null };
        if (input.stateId) current = { ...current, state: { id: input.stateId as string, name: "Done", type: "completed" } };
        return mutation(request, "issueUpdate");
      }
      if (request.query.includes("query WorkItemRef"))
        return { issue: request.variables.id === "ENG-2" ? current : parent() };
      return { issue: current };
    });
    const provider = createLinearProvider({ apiKey: "test", fetchImpl });
    const updated = await provider.update("ENG-2", {
      parent: "linear:ENG-1",
      priority: 2,
      estimate: 5,
      project: "Parser",
      labels: ["bug"],
      cycle: null,
    });

    expect(updated.parent).toBe("linear:ENG-1");
    expect(updates[0]).toEqual({
      parentId: "11111111-1111-4111-8111-111111111111",
      priority: 2,
      estimate: 5,
      projectId: "project-parser",
      labelIds: ["label-bug"],
      cycleId: null,
    });
    await provider.update("ENG-2", { parent: null, estimate: null });
    expect(updates[1]).toEqual({ parentId: null, estimate: null });
    await provider.update("ENG-2", {});
    expect(
      requests.filter((request) =>
        request.query.includes("mutation IssueUpdate"),
      ),
    ).toHaveLength(2);
  });

  it('clears nullable assignee and project relations instead of resolving empty names', async () => {
    const updates: Record<string, unknown>[] = [];
    let current = { ...child(), children: { nodes: [] } };
    const { fetchImpl } = await fakeLinear((request) => {
      if (request.query.includes('mutation IssueUpdate')) {
        const input = request.variables.input as Record<string, unknown>;
        updates.push(input);
        current = {
          ...current,
          assignee: input.assigneeId === null ? null : current.assignee,
          project: input.projectId === null ? null : current.project,
        };
        return mutation(request, 'issueUpdate');
      }
      return { issue: current };
    });
    const provider = createLinearProvider({ apiKey: 'test', fetchImpl });

    // Empty strings are the CLI's existing clearing convention for local items.
    // A Linear adapter must translate them to native nulls, not look up a user
    // or project whose name is the empty string.
    await provider.update('ENG-2', { assignee: '', project: '' });
    expect(updates).toEqual([{ assigneeId: null, projectId: null }]);
    const cleared = await provider.update('ENG-2', { assignee: null, project: null });
    expect(updates[1]).toEqual({ assigneeId: null, projectId: null });
    expect(cleared.assignee).toBeUndefined();
    expect(cleared.project).toBeUndefined();
  });

  it('allows cross-team parents when creating, reparenting and moving teams', async () => {
    const updates: Record<string, unknown>[] = [];
    const comments: Record<string, unknown>[] = [];
    const design = { id: 'team-design', key: 'DESIGN', name: 'Design' };
    const designParent = {
      ...parent(),
      id: '44444444-4444-4444-8444-444444444444',
      identifier: 'DESIGN-1',
      team: design,
    };
    let current = { ...child(), children: { nodes: [] } };
    const { fetchImpl, requests } = await fakeLinear((request) => {
      if (request.query.includes('query Teams'))
        return { teams: { nodes: [parent().team!, design] } };
      if (request.query.includes('query WorkItemRef')) {
        const ref = String(request.variables.id);
        if (ref === designParent.id || ref === designParent.identifier)
          return { issue: designParent };
        if (ref === parent().id || ref === parent().identifier)
          return { issue: parent() };
        return { issue: ref === current.id || ref === current.identifier ? current : null };
      }
      if (request.query.includes('mutation IssueCreate'))
        return mutation(request, 'issueCreate');
      if (request.query.includes('mutation IssueUpdate')) {
        const input = request.variables.input as Record<string, unknown>;
        updates.push(input);
        if (input.teamId === design.id)
          current = { ...current, team: design, identifier: 'DESIGN-2' };
        if (input.parentId === designParent.id) current = { ...current, parent: designParent };
        return { issueUpdate: { success: true, issue: current } };
      }
      if (request.query.includes('mutation CommentCreate')) {
        comments.push(request.variables.input as Record<string, unknown>);
        return { commentCreate: { success: true } };
      }
      const ref = String(request.variables.id);
      return { issue: ref === current.id || ref === current.identifier ? current : null };
    });
    const provider = createLinearProvider({ apiKey: 'test', fetchImpl });

    await provider.create({ title: 'Cross-team child', parent: 'ENG-1', team: 'Design' });
    const create = requests.find((request) => request.query.includes('mutation IssueCreate'))!;
    expect(create.variables.input).toMatchObject({ teamId: design.id, parentId: parent().id });

    const moved = await provider.update('ENG-2', { team: 'DESIGN', comment: 'Moved' });
    expect(updates[0]).toEqual({ teamId: design.id });
    expect(moved.id).toBe('linear:DESIGN-2');
    expect(moved.parent).toBe('linear:ENG-1');
    expect(comments).toEqual([{ issueId: current.id, body: 'Moved' }]);
    const reparented = await provider.update('DESIGN-2', { team: 'DESIGN', parent: 'DESIGN-1' });
    expect(updates[1]).toEqual({ teamId: design.id, parentId: designParent.id });
    expect(reparented.parent).toBe('linear:DESIGN-1');
  });

  it('rejects ancestor cycles through native IDs before mutation', async () => {
    const target = { ...child(), identifier: 'ENG-2' };
    const ancestor = { ...parent(), parent: target };
    const newParent = {
      ...parent(),
      id: '33333333-3333-4333-8333-333333333333',
      identifier: 'ENG-3',
      parent: { id: ancestor.id, identifier: ancestor.identifier },
    };
    const issues = [target, ancestor, newParent];
    const find = (ref: string) => issues.find((issue) => issue.id === ref || issue.identifier === ref) ?? null;
    const { fetchImpl, requests } = await fakeLinear((request) => {
      if (request.query.includes('query WorkItemRef'))
        return { issue: find(linearIssueId(String(request.variables.id))) };
      return { issue: target };
    });
    const provider = createLinearProvider({ apiKey: 'test', fetchImpl });

    // UUID addressing of the target must not hide the cycle: newParent ->
    // ancestor -> target would become a cycle if target adopted newParent.
    await expect(provider.update(target.id, { parent: 'ENG-3' })).rejects.toThrow(
      'parent/child cycle',
    );
    expect(requests.filter((request) => request.query.includes('WorkItemRef')).map((request) => request.variables.id)).toEqual([
      target.id,
      'ENG-3',
      ancestor.id,
      target.id,
    ]);
    expect(requests.some((request) => request.query.includes('mutation'))).toBe(false);
  });

  it('fails closed on incomplete, cyclic or unverifiably deep ancestry', async () => {
    const target = parent();
    let mode: 'missing' | 'preexisting' | 'deep' = 'missing';
    let deepLookups = 0;
    const { fetchImpl, requests } = await fakeLinear((request) => {
      const ref = String(request.variables.id);
      if (ref === target.id || ref === target.identifier) return { issue: target };
      if (mode === 'missing') return { issue: null };
      if (mode === 'preexisting') {
        const first = { ...child(), id: '33333333-3333-4333-8333-333333333333', identifier: 'ENG-100' };
        const second = { ...child(), id: '44444444-4444-4444-8444-444444444444', identifier: 'ENG-101', parent: { id: first.id } };
        first.parent = { id: second.id };
        return { issue: [first, second].find((issue) => issue.id === ref || issue.identifier === ref) ?? null };
      }
      // Every synthetic parent has one more parent beyond the traversal limit.
      const nativeId = `00000000-0000-4000-8000-${String(deepLookups + 1).padStart(12, '0')}`;
      deepLookups += 1;
      const nextId = `00000000-0000-4000-8000-${String(deepLookups + 1).padStart(12, '0')}`;
      return { issue: { ...child(), id: nativeId, identifier: nativeId, parent: { id: nextId } } };
    });
    const provider = createLinearProvider({ apiKey: 'test', fetchImpl });

    await expect(provider.update(target.id, { parent: 'ENG-404' })).rejects.toThrow('not found');
    mode = 'preexisting';
    await expect(provider.update(target.id, { parent: 'ENG-100' })).rejects.toThrow('already contains a cycle');
    mode = 'deep';
    await expect(provider.update(target.id, { parent: 'ENG-900' })).rejects.toThrow('ancestry exceeds 100');
    expect(deepLookups).toBe(100);
    expect(requests.some((request) => request.query.includes('mutation'))).toBe(false);
  });

  it('requires an HTTP(S) endpoint without an explicit test transport', () => {
    expect(() => createLinearProvider({ apiKey: 'test', endpoint: 'file:///etc/passwd' })).toThrow(WorkItemError);
    expect(() => createLinearProvider({ apiKey: 'test', endpoint: 'linear:test', fetchImpl: async () => new Response() })).not.toThrow();
  });

  it("validates hierarchy and lookup errors before creating or updating an issue", async () => {
    const { fetchImpl, requests } = await fakeLinear((request) => {
      if (request.query.includes("query Teams"))
        return { teams: { nodes: [parent().team!, { id: "team-design", key: "DESIGN", name: "Design" }] } };
      if (request.query.includes("mutation IssueCreate"))
        return mutation(request, "issueCreate");
      return { issue: { ...parent(), children: { nodes: [] } } };
    });
    const provider = createLinearProvider({ apiKey: "test", fetchImpl });

    await provider.create({ title: "Cross-team child", parent: "ENG-1", team: "DESIGN" });
    expect(requests.find((request) => request.query.includes("mutation IssueCreate"))?.variables.input).toMatchObject({
      teamId: "team-design",
      parentId: parent().id,
    });
    await expect(
      provider.update("ENG-1", { parent: "linear:eng-1" }),
    ).rejects.toThrow("own parent");
    await expect(
      provider.update("not an id", { parent: null }),
    ).rejects.toThrow("Invalid Linear issue id");
    expect(requests.filter((request) => request.query.includes("mutation"))).toHaveLength(1);
    expect(requests.find((request) => request.query.includes("mutation"))?.query).toContain("IssueCreate");
    const { fetchImpl: rejectedFetch } = await fakeLinear(() => ({
      commentCreate: { success: false },
    }));
    const rejected = createLinearProvider({ apiKey: 'test', fetchImpl: rejectedFetch });
    await expect(rejected.comment('ENG-1', 'not persisted')).rejects.toThrow('commentCreate');
    await expect(rejected.update('ENG-1', { comment: 'not persisted' })).rejects.toThrow('commentCreate');
  });
});
