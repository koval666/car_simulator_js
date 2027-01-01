@echo off
call "%~dp0vps-test.cmd" --limit
exit /b %errorlevel%
