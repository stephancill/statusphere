#!/bin/bash

# Monitor incomplete jobs in the database
# Runs in a loop, printing the count of incomplete jobs every 5 seconds

DB_PATH="./db.sqlite"
INTERVAL=5

echo "Monitoring incomplete jobs (press Ctrl+C to stop)..."
echo ""

# Initialize tracking variables
PREVIOUS_COMPLETED=0
PREVIOUS_TIME=$(date +%s)
FIRST_RUN=true

while true; do
  # Get counts
  INCOMPLETE=$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM jobs WHERE completedAt IS NULL AND status != 'failed';" 2>/dev/null)
  COMPLETED=$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM jobs WHERE completedAt IS NOT NULL AND status = 'completed';" 2>/dev/null)
  FAILED=$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM jobs WHERE status = 'failed';" 2>/dev/null)
  TOTAL=$(sqlite3 "$DB_PATH" "SELECT COUNT(*) FROM jobs;" 2>/dev/null)
  
  # Get current timestamp
  CURRENT_TIME=$(date +%s)
  TIMESTAMP=$(date '+%Y-%m-%d %H:%M:%S')
  
  # Calculate rate and remaining time (after first run)
  if [ "$FIRST_RUN" = false ] && [ "$INCOMPLETE" -gt 0 ]; then
    ELAPSED=$((CURRENT_TIME - PREVIOUS_TIME))
    COMPLETED_DELTA=$((COMPLETED - PREVIOUS_COMPLETED))
    
    if [ "$ELAPSED" -gt 0 ] && [ "$COMPLETED_DELTA" -gt 0 ]; then
      # Calculate rate (jobs per second)
      RATE=$(echo "scale=2; $COMPLETED_DELTA / $ELAPSED" | bc)
      
      # Calculate remaining time in seconds
      REMAINING_SECONDS=$(echo "scale=0; $INCOMPLETE / $RATE" | bc)
      
      # Convert to human readable format
      if [ "$REMAINING_SECONDS" -lt 60 ]; then
        REMAINING_TIME="${REMAINING_SECONDS}s"
      elif [ "$REMAINING_SECONDS" -lt 3600 ]; then
        MINUTES=$((REMAINING_SECONDS / 60))
        SECONDS=$((REMAINING_SECONDS % 60))
        REMAINING_TIME="${MINUTES}m ${SECONDS}s"
      else
        HOURS=$((REMAINING_SECONDS / 3600))
        MINUTES=$(((REMAINING_SECONDS % 3600) / 60))
        REMAINING_TIME="${HOURS}h ${MINUTES}m"
      fi
      
      # Format rate
      RATE_FORMATTED=$(printf "%.2f" "$RATE")
      
      echo "[$TIMESTAMP] Incomplete: $INCOMPLETE | Completed: $COMPLETED | Failed: $FAILED | Total: $TOTAL | Rate: ${RATE_FORMATTED}/s | ETA: $REMAINING_TIME"
    else
      echo "[$TIMESTAMP] Incomplete: $INCOMPLETE | Completed: $COMPLETED | Failed: $FAILED | Total: $TOTAL | Rate: calculating..."
    fi
  else
    if [ "$FIRST_RUN" = true ]; then
      echo "[$TIMESTAMP] Incomplete: $INCOMPLETE | Completed: $COMPLETED | Failed: $FAILED | Total: $TOTAL | Rate: calculating..."
      FIRST_RUN=false
    else
      echo "[$TIMESTAMP] Incomplete: $INCOMPLETE | Completed: $COMPLETED | Failed: $FAILED | Total: $TOTAL | ETA: complete!"
    fi
  fi
  
  # Update tracking variables
  PREVIOUS_COMPLETED=$COMPLETED
  PREVIOUS_TIME=$CURRENT_TIME
  
  # Wait before next check
  sleep "$INTERVAL"
done

