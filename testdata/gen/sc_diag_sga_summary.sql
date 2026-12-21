@@_prologue.sql diag_sga_summary
-- Run as SYSDBA in CDB$ROOT (run_gen.sh does this). The memory tables an ORA-04031 incident prints, taken on request:
-- 'oradebug dump sga_summary 1' writes "Begin Heap Summary Statistics Dump" with the largest uses of the shared pool, every
-- allocation by name, the extents, the reserved lists and the use by container. It reads the pool and changes nothing.
-- (alter session set events 'immediate trace name sga_summary level 1' runs without an error and writes no dump.)
oradebug setmypid
oradebug dump sga_summary 1
@@_epilogue.sql
