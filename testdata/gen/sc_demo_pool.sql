-- Demo "pool": one short web request in its own session (a client that connects per request).
-- run_gen.sh demo_pool starts hundreds of these, ten at a time; each writes its own small trace.
-- Usage: @sc_demo_pool.sql <kind: browse|order|report> <request number>
define KIND=&1
define REQ=&2
@@_prologue.sql demo_pool
variable cid number
variable oid number
alter session set events '10046 trace name context forever, level 12';
exec dbms_application_info.set_action('&KIND')
exec :cid := mod(&REQ * 37, 20000) + 1
@@_demo_pool_&KIND..sql
@@_epilogue.sql
