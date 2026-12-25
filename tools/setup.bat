@echo off
cd /d "%~dp0"
where py >nul 2>nul && (py -3 setup.py %*) || (python setup.py %*)
if errorlevel 1 echo Setup did not finish. You need Python 3.10 or later from python.org.
pause
