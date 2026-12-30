-- DAG-F03: additive local scope domain registry; not a production admission claim.
BEGIN;
SET LOCAL lock_timeout='10s';
SET LOCAL statement_timeout='60s';
SELECT pg_advisory_xact_lock(hashtext('dag_tenant/0101'));
CREATE SCHEMA dag_tenant;
CREATE FUNCTION dag_tenant.context() RETURNS TABLE(org_id text,tenant_id text,repo_id text,root_dag_id text)
LANGUAGE plpgsql STABLE AS $$ BEGIN
  org_id:=nullif(current_setting('app.org_id',true),''); tenant_id:=nullif(current_setting('app.tenant_id',true),'');
  repo_id:=nullif(current_setting('app.repo_id',true),''); root_dag_id:=nullif(current_setting('app.root_dag_id',true),'');
  IF org_id IS NULL OR tenant_id IS NULL OR repo_id IS NULL OR root_dag_id IS NULL THEN RAISE EXCEPTION 'tenant_context_missing'; END IF;
  RETURN NEXT;
END $$;
CREATE FUNCTION dag_tenant.budget(v jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE k text; n text; b jsonb:='{}'; BEGIN
  IF jsonb_typeof(v) IS DISTINCT FROM 'object' OR (SELECT array_agg(object_keys.key ORDER BY object_keys.key) FROM jsonb_object_keys(v) object_keys(key))
    IS DISTINCT FROM ARRAY['cost_micros','effects','storage_bytes','tokens']::text[] THEN RAISE EXCEPTION 'invalid_budget'; END IF;
  FOREACH k IN ARRAY ARRAY['tokens','cost_micros','storage_bytes','effects'] LOOP
    n:=v->>k;
    IF n !~ '^(0|[1-9][0-9]*)$' OR n::numeric>9223372036854775807 THEN RAISE EXCEPTION 'invalid_budget'; END IF;
    b:=b||jsonb_build_object(k,n::bigint);
  END LOOP; RETURN b;
END $$;
CREATE FUNCTION dag_tenant.path(v text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE p text; r text:=''; dir boolean; BEGIN
  IF v IS NULL OR v='' OR v LIKE '/%' OR position(chr(92) IN v)>0 OR v ~ '[[:cntrl:]]' OR position(chr(127) IN v)>0 THEN RAISE EXCEPTION 'invalid_path'; END IF;
  dir:=right(v,1)='/';
  FOREACH p IN ARRAY string_to_array(v,'/') LOOP
    IF p='..' THEN RAISE EXCEPTION 'invalid_path'; END IF;
    IF p IS DISTINCT FROM '' AND p IS DISTINCT FROM '.' THEN r:=r||(CASE WHEN r='' THEN '' ELSE '/' END)||p; END IF;
  END LOOP; IF dir AND r<>'' THEN r:=r||'/'; END IF; RETURN r;
END $$;
CREATE FUNCTION dag_tenant.paths(v jsonb) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE e jsonb; r jsonb:='[]'; p text; n text; BEGIN
  IF jsonb_typeof(v) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid_path'; END IF;
  FOR e IN SELECT value FROM jsonb_array_elements(v) LOOP
    IF jsonb_typeof(e)<>'object' OR jsonb_typeof(e->'repo_id')<>'string' OR jsonb_typeof(e->'path')<>'string'
      OR (SELECT array_agg(object_keys.key ORDER BY object_keys.key) FROM jsonb_object_keys(e) object_keys(key))
      IS DISTINCT FROM ARRAY['path','repo_id']::text[] THEN RAISE EXCEPTION 'invalid_path'; END IF;
    n:=e->>'repo_id'; p:=dag_tenant.path(e->>'path');
    IF n IS NULL OR btrim(n)<>n OR n='' OR n LIKE '%/%' THEN RAISE EXCEPTION 'invalid_path'; END IF;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(r) r_entry WHERE r_entry=jsonb_build_object('repo_id',n,'path',p)) THEN RAISE EXCEPTION 'duplicate_path'; END IF;
    r:=r||jsonb_build_object('repo_id',n,'path',p);
  END LOOP;
  RETURN (SELECT coalesce(jsonb_agg(entry ORDER BY entry->>'repo_id' COLLATE "C",entry->>'path' COLLATE "C"),'[]') FROM jsonb_array_elements(r) entry);
END $$;
CREATE FUNCTION dag_tenant.in_scope(child text,parent text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT parent='.' OR child=parent OR (right(parent,1)='/' AND left(child,length(parent))=parent);
$$;
CREATE TABLE dag_tenant.roots (
  org_id text NOT NULL,tenant_id text NOT NULL,repo_id text NOT NULL,root_dag_id text NOT NULL,
  max_children integer NOT NULL CHECK(max_children BETWEEN 1 AND 256),max_depth integer NOT NULL CHECK(max_depth BETWEEN 1 AND 16),
  idempotency_key text NOT NULL CHECK(idempotency_key ~ '^sha256:[0-9a-f]{64}$'),manifest_sha256 text NOT NULL CHECK(manifest_sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY(org_id,tenant_id,repo_id,root_dag_id)
) PARTITION BY HASH(org_id,tenant_id,repo_id,root_dag_id);
CREATE TABLE dag_tenant.domains (
  org_id text NOT NULL,tenant_id text NOT NULL,repo_id text NOT NULL,root_dag_id text NOT NULL,
  domain_id text NOT NULL,parent_domain_id text,parent_version bigint NOT NULL CHECK(parent_version>0),depth integer NOT NULL CHECK(depth>=0),
  manifest_sha256 text NOT NULL CHECK(manifest_sha256 ~ '^[0-9a-f]{64}$'),
  tokens_limit bigint NOT NULL CHECK(tokens_limit>=0),cost_micros_limit bigint NOT NULL CHECK(cost_micros_limit>=0),
  storage_bytes_limit bigint NOT NULL CHECK(storage_bytes_limit>=0),effects_limit bigint NOT NULL CHECK(effects_limit>=0),
  tokens_available bigint NOT NULL CHECK(tokens_available BETWEEN 0 AND tokens_limit),
  cost_micros_available bigint NOT NULL CHECK(cost_micros_available BETWEEN 0 AND cost_micros_limit),
  storage_bytes_available bigint NOT NULL CHECK(storage_bytes_available BETWEEN 0 AND storage_bytes_limit),
  effects_available bigint NOT NULL CHECK(effects_available BETWEEN 0 AND effects_limit),
  CHECK((parent_domain_id IS NULL)=(depth=0)),
  CHECK((parent_domain_id IS NULL)=(domain_id=root_dag_id)),
  PRIMARY KEY(org_id,tenant_id,repo_id,root_dag_id,domain_id),
  UNIQUE(org_id,tenant_id,repo_id,root_dag_id,domain_id,parent_version),
  FOREIGN KEY(org_id,tenant_id,repo_id,root_dag_id) REFERENCES dag_tenant.roots,
  FOREIGN KEY(org_id,tenant_id,repo_id,root_dag_id,parent_domain_id,parent_version) REFERENCES dag_tenant.domains(org_id,tenant_id,repo_id,root_dag_id,domain_id,parent_version),
  CHECK(tokens_available<=tokens_limit AND cost_micros_available<=cost_micros_limit AND storage_bytes_available<=storage_bytes_limit AND effects_available<=effects_limit)
) PARTITION BY HASH(org_id,tenant_id,repo_id,root_dag_id);
CREATE TABLE dag_tenant.domain_paths (
  org_id text NOT NULL,tenant_id text NOT NULL,repo_id text NOT NULL,root_dag_id text NOT NULL,domain_id text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('read','write')),ordinal integer NOT NULL CHECK(ordinal>=0),
  path_repo_id text NOT NULL CHECK(path_repo_id<>'' AND btrim(path_repo_id)=path_repo_id),path text NOT NULL CHECK(path=dag_tenant.path(path)),
  PRIMARY KEY(org_id,tenant_id,repo_id,root_dag_id,domain_id,kind,ordinal),
  UNIQUE(org_id,tenant_id,repo_id,root_dag_id,domain_id,kind,path_repo_id,path),
  FOREIGN KEY(org_id,tenant_id,repo_id,root_dag_id,domain_id) REFERENCES dag_tenant.domains
) PARTITION BY HASH(org_id,tenant_id,repo_id,root_dag_id);
CREATE TABLE dag_tenant.child_edges (
  org_id text NOT NULL,tenant_id text NOT NULL,repo_id text NOT NULL,root_dag_id text NOT NULL,
  idempotency_key text NOT NULL CHECK(idempotency_key ~ '^sha256:[0-9a-f]{64}$'),
  parent_domain_id text NOT NULL,parent_version bigint NOT NULL,domain_id text NOT NULL,
  manifest_sha256 text NOT NULL CHECK(manifest_sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY(org_id,tenant_id,repo_id,root_dag_id,idempotency_key),UNIQUE(org_id,tenant_id,repo_id,root_dag_id,domain_id),
  FOREIGN KEY(org_id,tenant_id,repo_id,root_dag_id,domain_id) REFERENCES dag_tenant.domains,
  FOREIGN KEY(org_id,tenant_id,repo_id,root_dag_id,parent_domain_id,parent_version) REFERENCES dag_tenant.domains(org_id,tenant_id,repo_id,root_dag_id,domain_id,parent_version)
) PARTITION BY HASH(org_id,tenant_id,repo_id,root_dag_id);
DO $$DECLARE n int; t text; BEGIN
  FOREACH t IN ARRAY ARRAY['roots','domains','domain_paths','child_edges'] LOOP
    FOR n IN 0..3 LOOP
      EXECUTE format('CREATE TABLE dag_tenant.%I PARTITION OF dag_tenant.%I FOR VALUES WITH (MODULUS 4,REMAINDER %s)',t||'_p'||n,t,n);
      EXECUTE format('ALTER TABLE dag_tenant.%I ENABLE ROW LEVEL SECURITY; ALTER TABLE dag_tenant.%I FORCE ROW LEVEL SECURITY',t||'_p'||n,t||'_p'||n);
      EXECUTE format('CREATE POLICY scoped ON dag_tenant.%I FOR ALL USING ((org_id,tenant_id,repo_id,root_dag_id)=(SELECT org_id,tenant_id,repo_id,root_dag_id FROM dag_tenant.context())) WITH CHECK ((org_id,tenant_id,repo_id,root_dag_id)=(SELECT org_id,tenant_id,repo_id,root_dag_id FROM dag_tenant.context()))',t||'_p'||n);
    END LOOP;
    EXECUTE format('ALTER TABLE dag_tenant.%I ENABLE ROW LEVEL SECURITY; ALTER TABLE dag_tenant.%I FORCE ROW LEVEL SECURITY',t,t);
    EXECUTE format('CREATE POLICY scoped ON dag_tenant.%I FOR ALL USING ((org_id,tenant_id,repo_id,root_dag_id)=(SELECT org_id,tenant_id,repo_id,root_dag_id FROM dag_tenant.context())) WITH CHECK ((org_id,tenant_id,repo_id,root_dag_id)=(SELECT org_id,tenant_id,repo_id,root_dag_id FROM dag_tenant.context()))',t);
  END LOOP;
END $$;
CREATE FUNCTION dag_tenant.scope_paths(scope_org text,scope_tenant text,scope_repo text,scope_root text,scope_domain text,scope_kind text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('repo_id',p.path_repo_id,'path',p.path) ORDER BY p.path_repo_id COLLATE "C",p.path COLLATE "C"),'[]')
  FROM dag_tenant.domain_paths p WHERE (p.org_id,p.tenant_id,p.repo_id,p.root_dag_id,p.domain_id,p.kind)=(scope_org,scope_tenant,scope_repo,scope_root,scope_domain,scope_kind);
$$;
CREATE FUNCTION dag_tenant.root_contract(o text,t text,rp text,root text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('budgets',jsonb_build_object('tokens',d.tokens_limit,'cost_micros',d.cost_micros_limit,'storage_bytes',d.storage_bytes_limit,'effects',d.effects_limit),
   'read_paths',dag_tenant.scope_paths(o,t,rp,root,root,'read'),'child_bound',r.max_children,'depth_bound',r.max_depth)
  FROM dag_tenant.roots r JOIN dag_tenant.domains d USING(org_id,tenant_id,repo_id,root_dag_id)
  WHERE (r.org_id,r.tenant_id,r.repo_id,r.root_dag_id,d.domain_id)=(o,t,rp,root,root) AND d.parent_domain_id IS NULL;
$$;
CREATE FUNCTION dag_tenant.child_contract(o text,t text,rp text,root text,id text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('parent_domain_id',d.parent_domain_id,'expected_parent_version',d.parent_version,
   'budget',jsonb_build_object('tokens',d.tokens_limit,'cost_micros',d.cost_micros_limit,'storage_bytes',d.storage_bytes_limit,'effects',d.effects_limit),
   'read_paths',dag_tenant.scope_paths(o,t,rp,root,id,'read'),'write_paths',dag_tenant.scope_paths(o,t,rp,root,id,'write'))
  FROM dag_tenant.domains d WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.domain_id)=(o,t,rp,root,id) AND d.parent_domain_id IS NOT NULL;
$$;
CREATE FUNCTION dag_tenant.immutable() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'history_immutable'; END$$;
CREATE FUNCTION dag_tenant.domain_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p dag_tenant.domains%ROWTYPE; r dag_tenant.roots%ROWTYPE; s dag_tenant.domains%ROWTYPE; BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'history_immutable'; END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.org_id IS DISTINCT FROM NEW.org_id OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR OLD.repo_id IS DISTINCT FROM NEW.repo_id OR OLD.root_dag_id IS DISTINCT FROM NEW.root_dag_id
      OR OLD.domain_id IS DISTINCT FROM NEW.domain_id OR OLD.parent_domain_id IS DISTINCT FROM NEW.parent_domain_id OR OLD.parent_version IS DISTINCT FROM NEW.parent_version
      OR OLD.depth IS DISTINCT FROM NEW.depth OR OLD.manifest_sha256 IS DISTINCT FROM NEW.manifest_sha256 OR OLD.tokens_limit IS DISTINCT FROM NEW.tokens_limit
      OR OLD.cost_micros_limit IS DISTINCT FROM NEW.cost_micros_limit OR OLD.storage_bytes_limit IS DISTINCT FROM NEW.storage_bytes_limit OR OLD.effects_limit IS DISTINCT FROM NEW.effects_limit
      OR NEW.tokens_available>OLD.tokens_available OR NEW.cost_micros_available>OLD.cost_micros_available OR NEW.storage_bytes_available>OLD.storage_bytes_available OR NEW.effects_available>OLD.effects_available
    THEN RAISE EXCEPTION 'domain_contract_immutable'; END IF;
    IF OLD.parent_domain_id IS NOT NULL THEN RETURN NEW; END IF;
  ELSIF TG_OP='INSERT' THEN
    IF NEW.parent_domain_id IS NULL THEN
      IF NEW.tokens_available<>NEW.tokens_limit OR NEW.cost_micros_available<>NEW.cost_micros_limit OR NEW.storage_bytes_available<>NEW.storage_bytes_limit OR NEW.effects_available<>NEW.effects_limit THEN RAISE EXCEPTION 'root_pool_immutable'; END IF;
      RETURN NEW;
    END IF;
  SELECT * INTO p FROM dag_tenant.domains d WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.domain_id,d.parent_version)
    =(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id,NEW.parent_domain_id,NEW.parent_version);
  IF NOT FOUND OR p.depth+1<>NEW.depth THEN RAISE EXCEPTION 'parent_version_mismatch'; END IF;
  SELECT * INTO r FROM dag_tenant.roots x WHERE (x.org_id,x.tenant_id,x.repo_id,x.root_dag_id)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id) FOR UPDATE;
  IF NEW.depth>r.max_depth OR (SELECT count(*) FROM dag_tenant.domains d WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.parent_domain_id)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id,NEW.parent_domain_id))>=r.max_children THEN RAISE EXCEPTION 'child_bound_exceeded'; END IF;
  SELECT * INTO s FROM dag_tenant.domains d WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.domain_id)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id,NEW.root_dag_id);
  IF p.domain_id<>NEW.root_dag_id AND (p.tokens_limit-NEW.tokens_limit<NEW.tokens_available OR p.cost_micros_limit-NEW.cost_micros_limit<NEW.cost_micros_available
    OR p.storage_bytes_limit-NEW.storage_bytes_limit<NEW.storage_bytes_available OR p.effects_limit-NEW.effects_limit<NEW.effects_available) THEN RAISE EXCEPTION 'budget_without_parent_debit'; END IF;
  IF (SELECT coalesce(sum(d.tokens_limit),0)+NEW.tokens_limit FROM dag_tenant.domains d WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id) AND d.depth>0)>s.tokens_limit
    OR (SELECT coalesce(sum(d.cost_micros_limit),0)+NEW.cost_micros_limit FROM dag_tenant.domains d WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id) AND d.depth>0)>s.cost_micros_limit
    OR (SELECT coalesce(sum(d.storage_bytes_limit),0)+NEW.storage_bytes_limit FROM dag_tenant.domains d WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id) AND d.depth>0)>s.storage_bytes_limit
    OR (SELECT coalesce(sum(d.effects_limit),0)+NEW.effects_limit FROM dag_tenant.domains d WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id) AND d.depth>0)>s.effects_limit THEN RAISE EXCEPTION 'blocked_budget'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION dag_tenant.verify_budgets() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
  IF EXISTS(SELECT 1 FROM dag_tenant.domains d LEFT JOIN LATERAL (SELECT coalesce(sum(c.tokens_limit),0) tokens,coalesce(sum(c.cost_micros_limit),0) cost_micros,
    coalesce(sum(c.storage_bytes_limit),0) storage_bytes,coalesce(sum(c.effects_limit),0) effects FROM dag_tenant.domains c
    WHERE (c.org_id,c.tenant_id,c.repo_id,c.root_dag_id)=(d.org_id,d.tenant_id,d.repo_id,d.root_dag_id)
      AND ((c.depth>0 AND d.parent_domain_id IS NULL) OR (c.parent_domain_id=d.domain_id AND d.parent_domain_id IS NOT NULL))) u ON true
    WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id)
    AND (d.tokens_available,d.cost_micros_available,d.storage_bytes_available,d.effects_available) IS DISTINCT FROM (d.tokens_limit-u.tokens,d.cost_micros_limit-u.cost_micros,d.storage_bytes_limit-u.storage_bytes,d.effects_limit-u.effects))
    THEN RAISE EXCEPTION 'budget_without_parent_debit'; END IF;
  IF EXISTS(SELECT 1 FROM dag_tenant.domains r LEFT JOIN LATERAL (SELECT coalesce(sum(d.tokens_limit),0) tokens,coalesce(sum(d.cost_micros_limit),0) cost_micros,
    coalesce(sum(d.storage_bytes_limit),0) storage_bytes,coalesce(sum(d.effects_limit),0) effects FROM dag_tenant.domains d
    WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id)=(r.org_id,r.tenant_id,r.repo_id,r.root_dag_id) AND d.depth>0) u ON true
    WHERE (r.org_id,r.tenant_id,r.repo_id,r.root_dag_id,r.domain_id,r.depth)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id,NEW.root_dag_id,0)
    AND (u.tokens>r.tokens_limit OR u.cost_micros>r.cost_micros_limit OR u.storage_bytes>r.storage_bytes_limit OR u.effects>r.effects_limit))
    THEN RAISE EXCEPTION 'blocked_budget'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER budget_contract AFTER INSERT OR UPDATE ON dag_tenant.domains DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dag_tenant.verify_budgets();
CREATE FUNCTION dag_tenant.path_guard() RETURNS trigger LANGUAGE plpgsql AS $$DECLARE authorized boolean; BEGIN
  IF NEW.domain_id=NEW.root_dag_id THEN
    IF NEW.kind<>'read' THEN RAISE EXCEPTION 'root_write_not_readable'; END IF;
    RETURN NEW;
  END IF;
  WITH RECURSIVE chain(org_id,tenant_id,repo_id,root_dag_id,domain_id,parent_domain_id) AS (
    SELECT d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.domain_id,d.parent_domain_id FROM dag_tenant.domains d
     WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.domain_id)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id,NEW.domain_id)
    UNION ALL SELECT d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.domain_id,d.parent_domain_id FROM dag_tenant.domains d JOIN chain l
      ON (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.domain_id)=(l.org_id,l.tenant_id,l.repo_id,l.root_dag_id,l.parent_domain_id))
  SELECT INTO authorized EXISTS(SELECT 1 FROM chain c JOIN dag_tenant.domain_paths p
    ON (p.org_id,p.tenant_id,p.repo_id,p.root_dag_id,p.domain_id,p.kind)=(c.org_id,c.tenant_id,c.repo_id,c.root_dag_id,c.domain_id,NEW.kind)
    WHERE c.domain_id<>NEW.domain_id AND p.path_repo_id=NEW.path_repo_id AND dag_tenant.in_scope(NEW.path,p.path));
  IF NOT authorized THEN RAISE EXCEPTION '%',NEW.kind||'_path_expansion'; END IF;
  IF NEW.kind='write' AND NOT EXISTS(SELECT 1 FROM dag_tenant.domain_paths r
    WHERE (r.org_id,r.tenant_id,r.repo_id,r.root_dag_id,r.domain_id,r.kind)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id,NEW.domain_id,'read')
    AND r.path_repo_id=NEW.path_repo_id AND dag_tenant.in_scope(NEW.path,r.path)) THEN RAISE EXCEPTION 'write_not_readable'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER domains_guard BEFORE INSERT OR UPDATE ON dag_tenant.domains FOR EACH ROW EXECUTE FUNCTION dag_tenant.domain_guard();
CREATE TRIGGER paths_guard BEFORE INSERT ON dag_tenant.domain_paths FOR EACH ROW EXECUTE FUNCTION dag_tenant.path_guard();
CREATE TRIGGER immutable_roots BEFORE UPDATE OR DELETE ON dag_tenant.roots FOR EACH ROW EXECUTE FUNCTION dag_tenant.immutable();
CREATE TRIGGER immutable_paths BEFORE UPDATE OR DELETE ON dag_tenant.domain_paths FOR EACH ROW EXECUTE FUNCTION dag_tenant.immutable();
CREATE TRIGGER immutable_edges BEFORE UPDATE OR DELETE ON dag_tenant.child_edges FOR EACH ROW EXECUTE FUNCTION dag_tenant.immutable();
CREATE FUNCTION dag_tenant.verify_contract() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m jsonb; d text; h text; expected text; BEGIN
  m:=dag_tenant.child_contract(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id,NEW.domain_id);
  IF TG_ARGV[0]='child_edges' THEN
    d:=encode(sha256(convert_to(m::text,'UTF8')),'hex');
    IF d IS DISTINCT FROM NEW.manifest_sha256 OR NEW.idempotency_key IS DISTINCT FROM 'sha256:'||d THEN RAISE EXCEPTION 'edge_manifest_mismatch'; END IF;
    RETURN NULL;
  END IF;
  IF TG_ARGV[0]='domain_paths' THEN
    SELECT dom.parent_domain_id,dom.manifest_sha256,encode(sha256(convert_to(coalesce(dag_tenant.child_contract(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id,NEW.domain_id),dag_tenant.root_contract(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id))::text,'UTF8')),'hex')
      INTO d,expected,h FROM dag_tenant.domains dom WHERE (dom.org_id,dom.tenant_id,dom.repo_id,dom.root_dag_id,dom.domain_id)=(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id,NEW.domain_id);
    IF expected IS DISTINCT FROM h THEN RAISE EXCEPTION 'domain_manifest_mismatch'; END IF;
    RETURN NULL;
  END IF;
  d:=NEW.parent_domain_id;
  IF d IS NULL THEN m:=dag_tenant.root_contract(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id); END IF;
  IF m IS NULL OR NEW.manifest_sha256 IS DISTINCT FROM encode(sha256(convert_to(m::text,'UTF8')),'hex') THEN
    IF d IS NULL THEN RAISE EXCEPTION 'root_contract_mismatch'; ELSE RAISE EXCEPTION 'domain_manifest_mismatch'; END IF;
  END IF;
  IF TG_ARGV[0]='domains' AND d IS NOT NULL AND NOT EXISTS(SELECT 1 FROM dag_tenant.child_edges edge
    WHERE (edge.org_id,edge.tenant_id,edge.repo_id,edge.root_dag_id,edge.domain_id,edge.parent_domain_id,edge.parent_version,edge.manifest_sha256)
    =(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id,NEW.domain_id,d,NEW.parent_version,NEW.manifest_sha256)) THEN RAISE EXCEPTION 'child_edge_required'; END IF;
  RETURN NULL;
END $$;
CREATE FUNCTION dag_tenant.verify_root() RETURNS trigger LANGUAGE plpgsql AS $$DECLARE m jsonb; BEGIN
  m:=dag_tenant.root_contract(NEW.org_id,NEW.tenant_id,NEW.repo_id,NEW.root_dag_id);
  IF m IS NULL OR NEW.manifest_sha256 IS DISTINCT FROM encode(sha256(convert_to(m::text,'UTF8')),'hex') OR NEW.idempotency_key<>'sha256:'||NEW.manifest_sha256 THEN RAISE EXCEPTION 'root_manifest_mismatch'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER root_contract AFTER INSERT ON dag_tenant.roots DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dag_tenant.verify_root();
CREATE CONSTRAINT TRIGGER path_contract AFTER INSERT ON dag_tenant.domain_paths DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dag_tenant.verify_contract('domain_paths');
CREATE CONSTRAINT TRIGGER child_contract AFTER INSERT ON dag_tenant.domains DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dag_tenant.verify_contract('domains');
CREATE CONSTRAINT TRIGGER edge_contract AFTER INSERT ON dag_tenant.child_edges DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dag_tenant.verify_contract('child_edges');
CREATE FUNCTION dag_tenant.card(v jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
 SELECT jsonb_build_object('parent_domain_id',v->>'parent_domain_id',
  'expected_parent_version',(v->>'expected_parent_version')::bigint,'budget',dag_tenant.budget(v->'budget'),
  'read_paths',dag_tenant.paths(v->'read_paths'),'write_paths',dag_tenant.paths(v->'write_paths'));
$$;
CREATE FUNCTION dag_tenant.register_root(v jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=dag_tenant,pg_temp AS $$
DECLARE s record; b jsonb; p jsonb; m jsonb; h text; prior text; BEGIN
  SELECT * INTO s FROM dag_tenant.context();
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws(chr(31),s.org_id,s.tenant_id,s.repo_id,s.root_dag_id),0));
  b:=dag_tenant.budget(v->'budgets'); p:=dag_tenant.paths(v->'read_paths');
  m:=jsonb_build_object('budgets',b,'read_paths',p,'child_bound',256,'depth_bound',16); h:=encode(sha256(convert_to(m::text,'UTF8')),'hex');
  INSERT INTO dag_tenant.roots SELECT s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,256,16,'sha256:'||h,h ON CONFLICT DO NOTHING RETURNING manifest_sha256 INTO prior;
  IF NOT FOUND THEN
    SELECT r.manifest_sha256 INTO prior FROM dag_tenant.roots r WHERE (r.org_id,r.tenant_id,r.repo_id,r.root_dag_id)=(s.org_id,s.tenant_id,s.repo_id,s.root_dag_id);
    IF prior IS DISTINCT FROM h THEN RAISE EXCEPTION 'idempotency_conflict'; END IF;
    RETURN jsonb_build_object('domain_id',s.root_dag_id,'manifest',dag_tenant.root_contract(s.org_id,s.tenant_id,s.repo_id,s.root_dag_id),'manifest_digest','sha256:'||prior,'replayed',true);
  END IF;
  INSERT INTO dag_tenant.domains SELECT s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,s.root_dag_id,NULL,1,0,h,b.tokens,b.cost_micros,b.storage_bytes,b.effects,b.tokens,b.cost_micros,b.storage_bytes,b.effects FROM jsonb_to_record(b) b(tokens bigint,cost_micros bigint,storage_bytes bigint,effects bigint);
  INSERT INTO dag_tenant.domain_paths SELECT s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,s.root_dag_id,'read',row_number() OVER(ORDER BY e->>'repo_id' COLLATE "C",e->>'path' COLLATE "C")-1,e->>'repo_id',e->>'path'
    FROM jsonb_array_elements(p) e;
  RETURN jsonb_build_object('domain_id',s.root_dag_id,'manifest',m,'manifest_digest','sha256:'||h,'replayed',false);
END $$;
CREATE FUNCTION dag_tenant.register_child(v jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=dag_tenant,pg_temp AS $$
DECLARE s record; p dag_tenant.domains%ROWTYPE; edge dag_tenant.child_edges%ROWTYPE; m jsonb; b record; h text; id text; BEGIN
  SELECT * INTO s FROM dag_tenant.context(); m:=dag_tenant.card(v);
  IF (m->>'expected_parent_version')::bigint<=0 OR btrim(m->>'parent_domain_id') IS DISTINCT FROM m->>'parent_domain_id' OR m->>'parent_domain_id'='' THEN RAISE EXCEPTION 'invalid_parent'; END IF;
  h:=encode(sha256(convert_to(m::text,'UTF8')),'hex'); id:='child-'||left(h,24);
  SELECT * INTO p FROM dag_tenant.domains d WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.domain_id)=(s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,m->>'parent_domain_id') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'parent_not_found'; END IF;
  SELECT * INTO edge FROM dag_tenant.child_edges x WHERE (x.org_id,x.tenant_id,x.repo_id,x.root_dag_id,x.idempotency_key)=(s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,'sha256:'||h);
  IF FOUND THEN
    IF edge.manifest_sha256<>h OR edge.domain_id<>id THEN RAISE EXCEPTION 'idempotency_conflict'; END IF;
    RETURN jsonb_build_object('domain_id',edge.domain_id,'manifest',dag_tenant.child_contract(s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,edge.domain_id),'manifest_digest','sha256:'||h,'replayed',true);
  END IF;
  IF p.parent_version<>(m->>'expected_parent_version')::bigint THEN RAISE EXCEPTION 'stale_parent_version'; END IF;
  SELECT * INTO b FROM jsonb_to_record(m->'budget') b(tokens bigint,cost_micros bigint,storage_bytes bigint,effects bigint);
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(m->'read_paths') e WHERE NOT EXISTS(SELECT 1 FROM dag_tenant.domain_paths q
    WHERE (q.org_id,q.tenant_id,q.repo_id,q.root_dag_id,q.domain_id,q.kind,q.path_repo_id)=(s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,p.domain_id,'read',e->>'repo_id') AND dag_tenant.in_scope(e->>'path',q.path))) THEN RAISE EXCEPTION 'read_path_expansion'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(m->'write_paths') e WHERE NOT EXISTS(SELECT 1 FROM dag_tenant.domain_paths q
    WHERE (q.org_id,q.tenant_id,q.repo_id,q.root_dag_id,q.domain_id,q.kind,q.path_repo_id)=(s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,p.domain_id,'write',e->>'repo_id') AND dag_tenant.in_scope(e->>'path',q.path))) THEN RAISE EXCEPTION 'write_path_expansion'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(m->'write_paths') e WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(m->'read_paths') r
    WHERE r->>'repo_id'=e->>'repo_id' AND dag_tenant.in_scope(e->>'path',r->>'path'))) THEN RAISE EXCEPTION 'write_not_readable'; END IF;
  IF p.tokens_limit<b.tokens OR p.cost_micros_limit<b.cost_micros OR p.storage_bytes_limit<b.storage_bytes OR p.effects_limit<b.effects THEN RAISE EXCEPTION 'blocked_budget'; END IF;
  UPDATE dag_tenant.domains d SET tokens_available=d.tokens_available-b.tokens,cost_micros_available=d.cost_micros_available-b.cost_micros,
    storage_bytes_available=d.storage_bytes_available-b.storage_bytes,effects_available=d.effects_available-b.effects
    WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.domain_id)=(s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,s.root_dag_id)
      AND (d.tokens_available,d.cost_micros_available,d.storage_bytes_available,d.effects_available)>=(b.tokens,b.cost_micros,b.storage_bytes,b.effects);
  IF NOT FOUND THEN RAISE EXCEPTION 'blocked_budget'; END IF;
  IF p.parent_domain_id IS NOT NULL THEN
    UPDATE dag_tenant.domains d SET tokens_available=d.tokens_available-b.tokens,cost_micros_available=d.cost_micros_available-b.cost_micros,
      storage_bytes_available=d.storage_bytes_available-b.storage_bytes,effects_available=d.effects_available-b.effects
      WHERE (d.org_id,d.tenant_id,d.repo_id,d.root_dag_id,d.domain_id)=(s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,p.domain_id);
  END IF;
  INSERT INTO dag_tenant.domains SELECT s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,id,p.domain_id,p.parent_version,p.depth+1,h,
    amount.tokens,amount.cost_micros,amount.storage_bytes,amount.effects,amount.tokens,amount.cost_micros,amount.storage_bytes,amount.effects FROM jsonb_to_record(m->'budget') amount(tokens bigint,cost_micros bigint,storage_bytes bigint,effects bigint);
  INSERT INTO dag_tenant.domain_paths SELECT s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,id,'read',row_number() OVER(ORDER BY e->>'repo_id' COLLATE "C",e->>'path' COLLATE "C")-1,e->>'repo_id',e->>'path' FROM jsonb_array_elements(m->'read_paths') e;
  INSERT INTO dag_tenant.domain_paths SELECT s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,id,'write',row_number() OVER(ORDER BY e->>'repo_id' COLLATE "C",e->>'path' COLLATE "C")-1,e->>'repo_id',e->>'path' FROM jsonb_array_elements(m->'write_paths') e;
  INSERT INTO dag_tenant.child_edges SELECT s.org_id,s.tenant_id,s.repo_id,s.root_dag_id,'sha256:'||h,p.domain_id,p.parent_version,id,h;
  RETURN jsonb_build_object('domain_id',id,'manifest',m,'manifest_digest','sha256:'||h,'replayed',false);
END $$;
-- Application logins receive only scoped SELECT and register_child EXECUTE, never table DML.
-- Grant register_root solely to a separate audited importer; its trusted definer owns the migration.
REVOKE EXECUTE ON FUNCTION dag_tenant.register_root(jsonb),dag_tenant.register_child(jsonb) FROM PUBLIC;
COMMIT;
